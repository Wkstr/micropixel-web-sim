// SPDX-License-Identifier: Apache-2.0
// 48-byte micropixel_event_t queue with periodic timer coalescing (elapsed_us + missed_count),
// axis coalescing, and priority STOP delivery.

import {
  ABI_STRUCT_SIZES,
  CoreEventId,
  InputEventId,
  ServiceId,
  Status,
  TimerEventId,
  TouchPhase,
} from "./generated.js";

export interface QueuedEvent {
  serviceId: number;
  eventId: number;
  flags?: number;
  source: number;
  timestampUs: bigint;
  status?: number;
  payload: Uint8Array; // 16 bytes
}

export const EVENT_WIRE_SIZE = ABI_STRUCT_SIZES.micropixel_event_t; // 48

export class EventQueue {
  private readonly queue: QueuedEvent[] = [];
  private sequence = 1;
  private readonly capacity: number;

  constructor(capacity = 256) {
    this.capacity = capacity;
  }

  get length(): number {
    return this.queue.length;
  }

  clear(): void {
    this.queue.length = 0;
  }

  removeWhere(predicate: (event: QueuedEvent) => boolean): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (predicate(this.queue[i])) {
        this.queue.splice(i, 1);
      }
    }
  }

  push(event: QueuedEvent): void {
    const payload = new Uint8Array(16);
    payload.set(event.payload.subarray(0, 16));
    const normalized: QueuedEvent = { ...event, payload };

    // Coalesce periodic timer expirations targeting the same handle
    if (
      normalized.serviceId === ServiceId.MICROPIXEL_SERVICE_TIMER &&
      normalized.eventId === TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED
    ) {
      const existing = this.queue.find(
        (e) =>
          e.serviceId === ServiceId.MICROPIXEL_SERVICE_TIMER &&
          e.eventId === TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED &&
          e.source === normalized.source,
      );
      if (existing) {
        const dvExisting = new DataView(existing.payload.buffer, existing.payload.byteOffset, 16);
        const dvNew = new DataView(normalized.payload.buffer, normalized.payload.byteOffset, 16);
        const prevElapsed = dvExisting.getBigUint64(0, true);
        const addElapsed = dvNew.getBigUint64(0, true);
        const prevMissed = dvExisting.getUint32(8, true);
        const addMissed = dvNew.getUint32(8, true) + 1;
        dvExisting.setBigUint64(0, prevElapsed + addElapsed, true);
        dvExisting.setUint32(8, prevMissed + addMissed, true);
        existing.timestampUs = normalized.timestampUs;
        return;
      }
    }

    // Coalesce analog axis samples targeting the same axis code
    if (
      normalized.serviceId === ServiceId.MICROPIXEL_SERVICE_INPUT &&
      normalized.eventId === InputEventId.MICROPIXEL_INPUT_EVENT_AXIS
    ) {
      const existing = this.queue.find(
        (e) =>
          e.serviceId === ServiceId.MICROPIXEL_SERVICE_INPUT &&
          e.eventId === InputEventId.MICROPIXEL_INPUT_EVENT_AXIS &&
          e.source === normalized.source,
      );
      if (existing) {
        existing.payload.set(normalized.payload);
        existing.timestampUs = normalized.timestampUs;
        return;
      }
    }

    // Coalesce Touch Move bursts for the same pointer ID (preserving required Down/Up/Cancel)
    if (
      normalized.serviceId === ServiceId.MICROPIXEL_SERVICE_INPUT &&
      normalized.eventId === InputEventId.MICROPIXEL_INPUT_EVENT_TOUCH
    ) {
      const phase = new DataView(normalized.payload.buffer, normalized.payload.byteOffset, 16).getUint16(10, true);
      if (phase === TouchPhase.MICROPIXEL_TOUCH_MOVE) {
        for (let i = this.queue.length - 1; i >= 0; i--) {
          const e = this.queue[i];
          if (
            e.serviceId === ServiceId.MICROPIXEL_SERVICE_INPUT &&
            e.eventId === InputEventId.MICROPIXEL_INPUT_EVENT_TOUCH &&
            e.source === normalized.source
          ) {
            const existingPhase = new DataView(e.payload.buffer, e.payload.byteOffset, 16).getUint16(10, true);
            if (existingPhase === TouchPhase.MICROPIXEL_TOUCH_MOVE) {
              e.payload.set(normalized.payload);
              e.timestampUs = normalized.timestampUs;
              return;
            }
            break;
          }
        }
      }
    }

    // Priority front-insert for CORE STOP
    if (
      normalized.serviceId === 0 &&
      normalized.eventId === CoreEventId.MICROPIXEL_CORE_EVENT_STOP
    ) {
      this.queue.unshift(normalized);
      return;
    }

    if (this.queue.length >= this.capacity) {
      // Drop oldest non-STOP event
      const dropIdx = this.queue.findIndex(
        (e) => !(e.serviceId === 0 && e.eventId === CoreEventId.MICROPIXEL_CORE_EVENT_STOP),
      );
      if (dropIdx >= 0) this.queue.splice(dropIdx, 1);
    }
    this.queue.push(normalized);
  }

  pop(): QueuedEvent | undefined {
    return this.queue.shift();
  }

  encodeInto(event: QueuedEvent, target: Uint8Array): void {
    if (target.byteLength < EVENT_WIRE_SIZE) {
      throw new Error("Target buffer smaller than micropixel_event_t (48 bytes)");
    }
    target.fill(0, 0, EVENT_WIRE_SIZE);
    const dv = new DataView(target.buffer, target.byteOffset, EVENT_WIRE_SIZE);
    dv.setUint16(0, EVENT_WIRE_SIZE, true);
    dv.setUint16(2, event.eventId & 0xffff, true);
    dv.setUint32(4, event.serviceId >>> 0, true);
    dv.setUint32(8, (event.flags ?? 0) >>> 0, true);
    dv.setUint32(12, event.source >>> 0, true);
    dv.setBigUint64(16, event.timestampUs, true);
    dv.setUint32(24, this.sequence++ >>> 0, true);
    dv.setInt32(28, event.status ?? Status.MICROPIXEL_STATUS_OK, true);
    target.set(event.payload.subarray(0, 16), 32);
  }
}
