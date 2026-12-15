// SPDX-License-Identifier: Apache-2.0
// Typed Main-Thread <-> Guest Worker protocol + lock-free SharedArrayBuffer command ring
// so Main Thread events wake Atomics.wait immediately even while Worker runs synchronously.

import type {
  AbiTraceEntry,
  AppDiagnostic,
  BoardProfile,
  HostSnapshot,
  LogEntry,
} from "@micropixel/sim-core";

export const SAB_RING_OFFSET = 32; // After 8 int32 header slots
export const SAB_TOTAL_BYTES = 128 * 1024; // 128 KiB control & event ring

// SharedArrayBuffer camera frame slot: [seq, width, height, active] + up to 320x240 RGBA
export const CAMERA_SAB_MAX_WIDTH = 320;
export const CAMERA_SAB_MAX_HEIGHT = 240;
export const CAMERA_SAB_HEADER_BYTES = 16;
export const CAMERA_SAB_TOTAL_BYTES = CAMERA_SAB_HEADER_BYTES + CAMERA_SAB_MAX_WIDTH * CAMERA_SAB_MAX_HEIGHT * 4;

// Header int32 indices inside SAB:
// 0..4 defined in @micropixel/sim-core wait-channel.ts
export const SAB_RING_WRITE_IDX = 5;
export const SAB_RING_READ_IDX = 6;

export interface PreDecodedAsset {
  id: number;
  name: string;
  format: string;
  rawBytes: Uint8Array;
  // Pre-decoded bitmap (BGRA8888) for png/jpeg
  bitmap?: { width: number; height: number; bgra: Uint8Array };
  // Pre-decoded audio (mono int16) for ogg_opus
  audio?: { sampleRate: number; monoSamples: Int16Array };
}

export type WorkerControlCmd =
  | { type: "touch"; phase: number; id: number; x: number; y: number; pressure: number }
  | { type: "key"; code: number; phase: number; repeatCount: number }
  | { type: "axis"; axis: number; value: number; deviceId: number }
  | { type: "sensor"; kind: number; values: [number, number, number, number] }
  | { type: "gpio"; lineNumber: number; level: 0 | 1 }
  | { type: "power"; batteryPercent: number; usbConnected: boolean }
  | { type: "gamepad"; connected: boolean }
  | { type: "volume"; percent: number; muted: boolean }
  | { type: "suspend" }
  | { type: "resume" }
  | { type: "stop" }
  | { type: "frame-ack" }
  | { type: "set-trace"; enabled: boolean }
  | { type: "request-snapshot" };

export interface WorkerLaunchMessage {
  type: "launch";
  mode: "sab" | "jspi";
  sab?: SharedArrayBuffer;
  cameraSab?: SharedArrayBuffer;
  board: BoardProfile;
  coreWasmBytes: Uint8Array;
  appId: string;
  title: string;
  version: string;
  pinnedMemory: boolean;
  guestWasmBytes: Uint8Array;
  assets: PreDecodedAsset[];
  locale: string;
  launchArguments: string[];
  initialKv: Record<string, string>;
  languageFontTtf?: Uint8Array | null;
  volumePercent: number;
  muted: boolean;
  traceEnabled: boolean;
}

export type MainToWorkerMessage =
  | WorkerLaunchMessage
  | { type: "cmd"; cmd: WorkerControlCmd }
  | { type: "camera-frame"; width: number; height: number; rgba: ArrayBuffer | null };

export type WorkerToMainMessage =
  | { type: "ready"; mode: "sab" | "jspi" }
  | {
      type: "frame";
      x: number;
      y: number;
      width: number;
      height: number;
      rgba: ArrayBuffer;
      frameCount: number;
      frameUs: number;
    }
  | { type: "audio"; sampleRate: number; samples: ArrayBuffer }
  | { type: "log"; entry: LogEntry }
  | { type: "trace"; entries: AbiTraceEntry[] }
  | { type: "snapshot"; snapshot: HostSnapshot; gpio: Array<{ lineNumber: number; mode: number; value: number; pwmDuty: number }> }
  | { type: "kv-persist"; entries: Record<string, string> }
  | { type: "haptics"; strengthPerMille: number; durationMs: number }
  | { type: "worker-state"; state: number }
  | { type: "exit"; exitCode: number; diagnostic: AppDiagnostic | null };

/** Lock-free single-producer/single-consumer JSON command ring inside SharedArrayBuffer. */
export class SabCommandRing {
  private readonly ctrl: Int32Array;
  private readonly buf: Uint8Array;
  private readonly capacity: number;
  private readonly enc = new TextEncoder();
  private readonly dec = new TextDecoder();

  constructor(sab: SharedArrayBuffer) {
    this.ctrl = new Int32Array(sab, 0, 8);
    this.buf = new Uint8Array(sab, SAB_RING_OFFSET);
    this.capacity = this.buf.byteLength;
  }

  push(cmd: WorkerControlCmd): boolean {
    const encoded = this.enc.encode(JSON.stringify(cmd));
    const needed = 4 + encoded.byteLength;
    if (needed >= this.capacity - 8) return false;

    const writeIdx = Atomics.load(this.ctrl, SAB_RING_WRITE_IDX);
    const readIdx = Atomics.load(this.ctrl, SAB_RING_READ_IDX);
    const used = (writeIdx - readIdx + this.capacity) % this.capacity;
    if (used + needed >= this.capacity - 4) return false;

    let pos = writeIdx;
    const writeByte = (b: number) => {
      this.buf[pos] = b;
      pos = (pos + 1) % this.capacity;
    };
    const len = encoded.byteLength;
    writeByte(len & 0xff);
    writeByte((len >>> 8) & 0xff);
    writeByte((len >>> 16) & 0xff);
    writeByte((len >>> 24) & 0xff);
    for (let i = 0; i < len; i++) writeByte(encoded[i]);

    Atomics.store(this.ctrl, SAB_RING_WRITE_IDX, pos);
    Atomics.add(this.ctrl, 0, 1); // SAB_SIGNAL_INDEX
    Atomics.notify(this.ctrl, 0);
    return true;
  }

  drain(): WorkerControlCmd[] {
    const out: WorkerControlCmd[] = [];
    let readIdx = Atomics.load(this.ctrl, SAB_RING_READ_IDX);
    const writeIdx = Atomics.load(this.ctrl, SAB_RING_WRITE_IDX);
    const readByte = () => {
      const b = this.buf[readIdx];
      readIdx = (readIdx + 1) % this.capacity;
      return b;
    };

    while (readIdx !== writeIdx) {
      const b0 = readByte();
      const b1 = readByte();
      const b2 = readByte();
      const b3 = readByte();
      const len = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = readByte();
      try {
        out.push(JSON.parse(this.dec.decode(bytes)) as WorkerControlCmd);
      } catch {
        // Ignore corrupted entry
      }
    }
    Atomics.store(this.ctrl, SAB_RING_READ_IDX, readIdx);
    return out;
  }
}
