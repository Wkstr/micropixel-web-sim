// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  ABI_CONSTANTS,
  ABI_STRUCT_SIZES,
  AppClock,
  AppKvStorage,
  DEFAULT_BOARD_ID,
  EventQueue,
  ManualClockSource,
  ServiceId,
  Status,
  SystemLogRing,
  TimerEventId,
  fnv1a32,
  getBoardProfile,
  listBoardProfiles,
  validateGuestWasm,
} from "../index.js";

describe("@micropixel/sim-core unit tests", () => {
  it("exposes ABI 2.0 version and wire struct sizes", () => {
    expect(ABI_CONSTANTS.MICROPIXEL_ABI_VERSION).toBe((2 << 16) | 0);
    expect(ABI_STRUCT_SIZES.micropixel_event_t).toBe(48);
    expect(ABI_STRUCT_SIZES.micropixel_graphics_info_t).toBe(48);
    expect(ABI_STRUCT_SIZES.micropixel_service_info_t).toBe(48);
  });

  it("matches build_app_bundle.py FNV-1a 32-bit asset IDs", () => {
    expect(fnv1a32("launch")).toBe(4055382118);
    expect(fnv1a32("burst.normal")).toBe(429676938);
    expect(fnv1a32("food.normal")).toBe(877131314);
  });

  it("loads 12 board profiles with reterminal-d1001 as default", () => {
    expect(DEFAULT_BOARD_ID).toBe("reterminal-d1001");
    const boards = listBoardProfiles();
    expect(boards.length).toBe(12);
    const d1001 = getBoardProfile("reterminal-d1001");
    expect(d1001.display?.width).toBe(800);
    expect(d1001.display?.height).toBe(1280);
    expect(d1001.skin).toBe("skins/reterminal-d1001.json");
    const watcher = getBoardProfile("sensecap-watcher");
    expect(watcher.display?.shape).toBe("circle");
    expect(watcher.display?.safeInset.top).toBe(60);
  });

  it("freezes AppClock accurately during Suspend/Resume", () => {
    const manual = new ManualClockSource();
    const clock = new AppClock(manual);
    manual.advanceMs(100);
    expect(clock.nowUs()).toBe(100_000n);
    clock.suspend();
    manual.advanceMs(500);
    expect(clock.nowUs()).toBe(100_000n);
    clock.resume();
    manual.advanceMs(50);
    expect(clock.nowUs()).toBe(150_000n);
  });

  it("coalesces backlogged periodic timer events with elapsed_us and missed_count", () => {
    const q = new EventQueue();
    const mkPayload = (elapsed: bigint) => {
      const b = new Uint8Array(16);
      new DataView(b.buffer).setBigUint64(0, elapsed, true);
      return b;
    };
    q.push({
      serviceId: ServiceId.MICROPIXEL_SERVICE_TIMER,
      eventId: TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED,
      source: 7,
      timestampUs: 1000n,
      payload: mkPayload(1000n),
    });
    q.push({
      serviceId: ServiceId.MICROPIXEL_SERVICE_TIMER,
      eventId: TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED,
      source: 7,
      timestampUs: 2000n,
      payload: mkPayload(1000n),
    });
    expect(q.length).toBe(1);
    const ev = q.pop()!;
    const dv = new DataView(ev.payload.buffer);
    expect(dv.getBigUint64(0, true)).toBe(2000n);
    expect(dv.getUint32(8, true)).toBe(1);
  });

  it("enforces runtime_nvs KV quotas (16 KiB / 16 keys / 4 KiB value)", () => {
    const kv = new AppKvStorage();
    const enc = new TextEncoder();
    const big = new Uint8Array(4097);
    expect(kv.set(enc.encode("too_big"), big, 0n)).toBe(Status.MICROPIXEL_STATUS_INVALID_ARGUMENT);
    for (let i = 0; i < 16; i++) {
      expect(kv.set(enc.encode(`k${i}`), enc.encode("v"), BigInt(i * 1_000_000))).toBe(Status.MICROPIXEL_STATUS_OK);
    }
    expect(kv.set(enc.encode("k16"), enc.encode("v"), 20_000_000n)).toBe(Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED);
  });

  it("paginates SystemLogRing with Remote Console cursor semantics", () => {
    const ring = new SystemLogRing(10, "sess-a");
    ring.write("host", 2, "", "boot", 10);
    ring.write("app", 2, "demo", "hello", 20);
    const p1 = ring.read({ appSessionId: "sess-a", afterSequence: 0 }, "app");
    expect(p1.entries).toHaveLength(1);
    expect(p1.entries[0].message).toBe("hello");
    const p2 = ring.read({ appSessionId: "sess-a", afterSequence: p1.nextSequence }, "app");
    expect(p2.entries).toHaveLength(0);
  });

  it("rejects non-WASM payloads in validateGuestWasm", () => {
    const res = validateGuestWasm(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("invalid_wasm_magic");
  });
});
