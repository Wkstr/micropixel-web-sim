// SPDX-License-Identifier: Apache-2.0
// MicroPixel ABI 2.0 Host Runtime (7 Core Imports + 14 Services).
// Isomorphic: runs identically in Browser Web Workers (SAB or JSPI) and Node.js headless CI.

import {
  ABI_CONSTANTS,
  ABI_STRUCT_SIZES,
  AudioEventId,
  AudioMethod,
  CameraMethod,
  CoreEventId,
  DevicesEventId,
  DevicesMethod,
  GpioEventId,
  GpioMethod,
  GraphicsCapability,
  GraphicsChannel,
  GraphicsEventId,
  GraphicsMethod,
  HapticsEventId,
  HapticsMethod,
  InputCapability,
  InputEventId,
  InputMethod,
  PixelFormat,
  PowerInfoEventId,
  PowerInfoMethod,
  RandomMethod,
  ResourceMethod,
  SensorsMethod,
  ServiceFlag,
  ServiceId,
  Status,
  StorageMethod,
  SurfaceCreateFlag,
  SurfaceNativeFlag,
  SurfacePresentFlag,
  SystemMethod,
  TextureFlag,
  TimerEventId,
  TimerMethod,
  encodeInterfaceVersion,
} from "./generated.js";
import { AppClock } from "./clock.js";
import { EVENT_WIRE_SIZE, EventQueue } from "./event-queue.js";
import type { WaitChannel } from "./wait-channel.js";
import { fontProfileIndex, type BoardProfile } from "../boards/index.js";
import type { CoreDirtyRect, CoreWasmBridge } from "../core-bridge.js";
import {
  AbiTraceRing,
  type AppDiagnostic,
  type AppLifecycle,
  type HostSnapshot,
} from "../control/diagnostics.js";
import { SystemLogRing } from "../control/log-ring.js";
import type { AppAssetEntry, LoadedAppPackage } from "../control/package-loader.js";
import { AudioService, type OpusDecodeFn } from "../services/audio.js";
import {
  PluggablePeripheralRouter,
  VirtualPeripheralBackend,
  type PowerStateSnapshot,
} from "../services/peripheral-backend.js";
import { AppKvStorage, type KvPersistAdapter } from "../services/storage.js";
import { DEFAULT_MAX_LINEAR_MEMORY_BYTES, validateGuestWasm } from "../wasm/validate.js";

export interface DecodedBitmap {
  width: number;
  height: number;
  pixelFormat: number; // MICROPIXEL_PIXEL_FORMAT_*
  pixels: Uint8Array;
}

export type ImageDecodeFn = (
  asset: AppAssetEntry,
  scaleNum: number,
  scaleDen: number,
) => DecodedBitmap | null;

export interface FramePresentEvent {
  dirty: CoreDirtyRect;
  rgba: Uint8Array;
  frameCount: number;
  frameUs: number;
}

export interface MicroPixelHostOptions {
  board: BoardProfile;
  core: CoreWasmBridge;
  waitChannel: WaitChannel;
  clock?: AppClock;
  logs?: SystemLogRing;
  trace?: AbiTraceRing;
  locale?: string;
  launchArguments?: string[];
  deterministicSeed?: number;
  initialKv?: Record<string, Uint8Array | string>;
  kvPersist?: KvPersistAdapter;
  decodeImage?: ImageDecodeFn;
  decodeOpus?: OpusDecodeFn;
  onFrame?: (frame: FramePresentEvent) => void;
  onHapticsVisual?: (strengthPerMille: number, durationMs: number) => void;
  onLifecycleChange?: (lifecycle: AppLifecycle) => void;
  onServiceCall?: (serviceId: number, methodId: number) => void;
  maxLinearMemoryBytes?: number;
}

interface TimerSlot {
  handle: number;
  active: boolean;
  nextDueUs: bigint;
  periodUs: bigint;
  lastFiredUs: bigint;
}

interface TextureSlot {
  handle: number;
  width: number;
  height: number;
  physicalWidth: number;
  physicalHeight: number;
  pixelFormat: number;
  flags: number;
  pixels: Uint8Array;
}

interface DirectSurfaceRuntime {
  handle: number;
  width: number;
  height: number;
  bufferCount: number;
  flags: number;
  inFlight: Set<number>;
  heldScanoutIndex: number | null;
}

const MAX_TIMERS = 32;
const MAX_TEXTURES = 128;
const MAX_SCENE_BYTES = 128 * 1024;
const MAX_RASTER_BYTES = 32 * 1024;
const MAX_TEXT_BYTES = 1024;
const MAX_SURFACE_BUFFERS = 3;

const STATUS_NAMES: ReadonlyMap<number, string> = new Map(
  Object.entries(Status).map(([name, code]) => [code, name]),
);

function formatStatusCode(code: number): string {
  return STATUS_NAMES.get(code) ?? "UNKNOWN_STATUS";
}

export class MicroPixelHost {
  readonly board: BoardProfile;
  readonly core: CoreWasmBridge;
  readonly clock: AppClock;
  readonly events: EventQueue;
  readonly logs: SystemLogRing;
  readonly trace: AbiTraceRing;
  readonly kv: AppKvStorage;
  readonly audio: AudioService;
  readonly virtualPeripherals: VirtualPeripheralBackend;
  readonly peripherals: PluggablePeripheralRouter;

  private readonly waitChannel: WaitChannel;
  private readonly decodeImage?: ImageDecodeFn;
  private readonly onFrame?: (frame: FramePresentEvent) => void;
  private readonly onLifecycleChange?: (lifecycle: AppLifecycle) => void;
  private readonly onServiceCall?: (serviceId: number, methodId: number) => void;
  private readonly maxLinearMemoryBytes: number;
  private lastAudioPumpUs = 0n;

  private guestMemory: WebAssembly.Memory | null = null;
  private appPackage: LoadedAppPackage | null = null;
  private lifecycle: AppLifecycle = "idle";
  private lastDiagnostic: AppDiagnostic | null = null;
  private generation = 1;
  private locale: string;
  private launchArguments: string[];
  private prngState: number | null;
  private stopRequested = false;

  // Service handles: handle -> serviceId
  private readonly openedServices = new Map<number, number>();
  private nextServiceHandle = 1;

  // Timers
  private readonly timers = new Map<number, TimerSlot>();
  private nextTimerHandle = 1;

  // Textures
  private readonly textures = new Map<number, TextureSlot>();
  private nextTextureGen = 1;

  // DirectSurface
  private directSurface: DirectSurfaceRuntime | null = null;
  private nextSurfaceHandle = 1;
  private hasRasterPalette = false;

  // Perf counters
  private frameCount = 0;
  private lastFrameUs = 0;
  private lastDamageCount = 0;
  private graphicsMode: "scene" | "direct_surface" | "none" = "none";
  private lastSceneSubmitErrorStatus = 0;
  private fpsWindowFrames = 0;
  private fpsWindowStartUs = 0n;
  private measuredFps = 0;
  private workerBusyPercent = 0;
  private dutyWindowStartUs = 0n;
  private dutyWindowIdleUs = 0n;
  private watchdogPeakMs = 0;
  private lastCheckpointUs = 0n;

  constructor(options: MicroPixelHostOptions) {
    this.board = options.board;
    this.core = options.core;
    this.waitChannel = options.waitChannel;
    this.clock = options.clock ?? new AppClock();
    this.events = new EventQueue(256);
    this.logs = options.logs ?? new SystemLogRing();
    this.trace = options.trace ?? new AbiTraceRing();
    this.locale = options.locale ?? "en";
    this.launchArguments = options.launchArguments ?? [];
    this.prngState = options.deterministicSeed !== undefined ? options.deterministicSeed >>> 0 : null;
    this.decodeImage = options.decodeImage;
    this.onFrame = options.onFrame;
    this.onLifecycleChange = options.onLifecycleChange;
    this.onServiceCall = options.onServiceCall;
    this.maxLinearMemoryBytes = options.maxLinearMemoryBytes ?? DEFAULT_MAX_LINEAR_MEMORY_BYTES;

    this.kv = new AppKvStorage(options.initialKv, undefined, options.kvPersist);

    this.virtualPeripherals = new VirtualPeripheralBackend(this.board, {
      onDeviceEvent: (added, deviceId, kind, gen) => {
        const payload = new Uint8Array(16);
        const dv = new DataView(payload.buffer);
        dv.setUint32(0, deviceId, true);
        dv.setUint16(4, kind, true);
        dv.setUint32(8, gen, true);
        this.events.push({
          serviceId: ServiceId.MICROPIXEL_SERVICE_DEVICES,
          eventId: added
            ? DevicesEventId.MICROPIXEL_DEVICES_EVENT_ADDED
            : DevicesEventId.MICROPIXEL_DEVICES_EVENT_REMOVED,
          source: deviceId,
          timestampUs: this.clock.nowUs(),
          payload,
        });
      },
      onGpioEdge: (handle, value, edge) => {
        const payload = new Uint8Array(16);
        const dv = new DataView(payload.buffer);
        dv.setUint32(0, value, true);
        dv.setUint32(4, edge, true);
        this.events.push({
          serviceId: ServiceId.MICROPIXEL_SERVICE_GPIO,
          eventId: GpioEventId.MICROPIXEL_GPIO_EVENT_EDGE,
          source: handle,
          timestampUs: this.clock.nowUs(),
          payload,
        });
      },
      onHapticsFinished: (handle) => {
        this.events.push({
          serviceId: ServiceId.MICROPIXEL_SERVICE_HAPTICS,
          eventId: HapticsEventId.MICROPIXEL_HAPTICS_EVENT_FINISHED,
          source: handle,
          timestampUs: this.clock.nowUs(),
          payload: new Uint8Array(16),
        });
      },
      onHapticsVisual: options.onHapticsVisual,
      onPowerChanged: (state: PowerStateSnapshot) => {
        const payload = new Uint8Array(16);
        const dv = new DataView(payload.buffer);
        dv.setUint16(0, state.source, true);
        dv.setUint32(4, state.flags, true);
        dv.setUint8(8, state.batteryPercent);
        this.events.push({
          serviceId: ServiceId.MICROPIXEL_SERVICE_POWER,
          eventId: PowerInfoEventId.MICROPIXEL_POWER_EVENT_CHANGED,
          source: state.deviceId,
          timestampUs: this.clock.nowUs(),
          payload,
        });
      },
    });
    this.peripherals = new PluggablePeripheralRouter(this.virtualPeripherals);

    if (this.board.display) {
      this.core.initDisplay(
        this.board.display.width,
        this.board.display.height,
        this.board.display.pixelFormat,
        this.board.display.byteSwapped,
        fontProfileIndex(this.board.fontProfile),
      );
    }

    this.audio = new AudioService(
      this.core,
      this.board.audio.sampleRateHz || 16000,
      {
        onPlaybackFinished: (playbackHandle) => {
          const payload = new Uint8Array(16);
          new DataView(payload.buffer).setUint32(0, playbackHandle, true);
          this.events.push({
            serviceId: ServiceId.MICROPIXEL_SERVICE_AUDIO,
            eventId: AudioEventId.MICROPIXEL_AUDIO_EVENT_PLAYBACK_FINISHED,
            source: playbackHandle,
            timestampUs: this.clock.nowUs(),
            payload,
          });
        },
        onPcmStreamLowWater: (streamHandle, freeFrames) => {
          const payload = new Uint8Array(16);
          const dv = new DataView(payload.buffer);
          dv.setUint32(0, streamHandle, true);
          dv.setUint32(4, freeFrames, true);
          this.events.push({
            serviceId: ServiceId.MICROPIXEL_SERVICE_AUDIO,
            eventId: AudioEventId.MICROPIXEL_AUDIO_EVENT_PCM_STREAM_LOW_WATER,
            source: streamHandle,
            timestampUs: this.clock.nowUs(),
            payload,
          });
        },
      },
      options.decodeOpus,
    );
  }

  private setLifecycle(next: AppLifecycle): void {
    if (this.lifecycle !== next) {
      this.lifecycle = next;
      this.generation++;
      this.onLifecycleChange?.(next);
    }
  }

  private recordWaitIdle(idleUs: bigint, nowUs: bigint): void {
    if (this.dutyWindowStartUs === 0n) {
      this.dutyWindowStartUs = nowUs;
      this.dutyWindowIdleUs = 0n;
      return;
    }
    if (idleUs > 0n) {
      this.dutyWindowIdleUs += idleUs;
    }
    const elapsed = nowUs - this.dutyWindowStartUs;
    if (elapsed >= 500_000n) {
      const clampedIdle = this.dutyWindowIdleUs > elapsed ? elapsed : this.dutyWindowIdleUs;
      const busy = Math.round((1 - Number(clampedIdle) / Number(elapsed)) * 100);
      this.workerBusyPercent = Math.max(0, Math.min(100, busy));
      this.dutyWindowStartUs = nowUs;
      this.dutyWindowIdleUs = 0n;
    }
  }

  private recordCheckpoint(): void {
    this.waitChannel.checkpoint();
    const now = this.clock.nowUs();
    if (this.lastCheckpointUs > 0n && now > this.lastCheckpointUs) {
      const deltaMs = Number(now - this.lastCheckpointUs) / 1000;
      if (deltaMs > this.watchdogPeakMs) this.watchdogPeakMs = deltaMs;
    }
    this.lastCheckpointUs = now;
  }

  private setDiagnostic(diag: AppDiagnostic): void {
    this.lastDiagnostic = diag;
    this.generation++;
  }

  getSnapshot(): HostSnapshot {
    return {
      protocolVersion: 1,
      sessionId: this.logs.getAppSessionId(),
      boardId: this.board.id,
      activeAppId: this.appPackage?.appId ?? "",
      lifecycle: this.lifecycle,
      generation: this.generation,
      uptimeMs: Number(this.clock.nowUs() / 1000n),
      lastAppDiagnostic: this.lastDiagnostic,
      quotas: {
        linearMemoryBytes: this.guestMemory ? this.guestMemory.buffer.byteLength : 0,
        linearMemoryMaxBytes: this.maxLinearMemoryBytes,
        kvUsedBytes: this.kv.getUsedBytes(),
        kvMaxBytes: this.kv.getQuotas().maxTotalBytes,
        kvKeyCount: this.kv.getKeyCount(),
        kvMaxKeys: this.kv.getQuotas().maxKeys,
        textureCount: this.textures.size,
        textureMaxCount: MAX_TEXTURES,
        watchdogPeakMs: Math.round(this.watchdogPeakMs * 10) / 10,
        watchdogLimitMs: 3000,
      },
      graphics: {
        fps: this.measuredFps,
        frameCount: this.frameCount,
        lastFrameUs: this.lastFrameUs,
        lastDamageCount: this.lastDamageCount,
        mode: this.graphicsMode,
        workerBusyPercent: this.workerBusyPercent,
      },
    };
  }

  // ---- External input / lifecycle injection ----
  injectTouch(phase: number, id: number, x: number, y: number, pressurePerMille = 0): void {
    const payload = new Uint8Array(16);
    const dv = new DataView(payload.buffer);
    dv.setInt32(0, Math.round(x), true);
    dv.setInt32(4, Math.round(y), true);
    dv.setUint16(8, Math.max(0, Math.min(1000, Math.round(pressurePerMille))), true);
    dv.setUint16(10, phase & 0xffff, true);
    this.events.push({
      serviceId: ServiceId.MICROPIXEL_SERVICE_INPUT,
      eventId: InputEventId.MICROPIXEL_INPUT_EVENT_TOUCH,
      source: id >>> 0,
      timestampUs: this.clock.nowUs(),
      payload,
    });
  }

  injectKey(code: number, phase: number, repeatCount = 0, modifiers = 0): void {
    const payload = new Uint8Array(16);
    const dv = new DataView(payload.buffer);
    dv.setUint16(0, code & 0xffff, true);
    dv.setUint16(2, phase & 0xffff, true);
    dv.setUint32(4, repeatCount >>> 0, true);
    dv.setUint32(8, modifiers >>> 0, true);
    this.events.push({
      serviceId: ServiceId.MICROPIXEL_SERVICE_INPUT,
      eventId: InputEventId.MICROPIXEL_INPUT_EVENT_KEY,
      source: code >>> 0,
      timestampUs: this.clock.nowUs(),
      payload,
    });
  }

  injectAxis(axis: number, value: number, deviceId = 0): void {
    const payload = new Uint8Array(16);
    const dv = new DataView(payload.buffer);
    dv.setUint16(0, axis & 0xffff, true);
    dv.setInt32(4, Math.max(-32767, Math.min(32767, Math.round(value))), true);
    dv.setUint32(8, deviceId >>> 0, true);
    this.events.push({
      serviceId: ServiceId.MICROPIXEL_SERVICE_INPUT,
      eventId: InputEventId.MICROPIXEL_INPUT_EVENT_AXIS,
      source: axis >>> 0,
      timestampUs: this.clock.nowUs(),
      payload,
    });
  }

  requestStop(): void {
    this.stopRequested = true;
    this.events.push({
      serviceId: 0,
      eventId: CoreEventId.MICROPIXEL_CORE_EVENT_STOP,
      source: 0,
      timestampUs: this.clock.nowUs(),
      payload: new Uint8Array(16),
    });
  }

  suspend(): void {
    if (this.lifecycle !== "running") return;
    this.clock.suspend();
    this.setLifecycle("suspended");
  }

  resume(): void {
    if (this.lifecycle !== "suspended") return;
    this.clock.resume();
    this.setLifecycle("running");
    this.events.push({
      serviceId: 0,
      eventId: CoreEventId.MICROPIXEL_CORE_EVENT_RESUME,
      source: 0,
      timestampUs: this.clock.nowUs(),
      payload: new Uint8Array(16),
    });
  }

  /** Advance timers, virtual audio drain & peripheral timed events up to current app clock. Returns earliest remaining timer delta or null. */
  pumpTimers(): bigint | null {
    const now = this.clock.nowUs();
    this.peripherals.tick(now);

    // Drain active PCM streams / playbacks in virtual time when audio pump advances
    if (this.audio.hasActiveOutput()) {
      if (this.lastAudioPumpUs === 0n) {
        this.lastAudioPumpUs = now;
      } else if (now > this.lastAudioPumpUs) {
        const deltaUs = Number(now - this.lastAudioPumpUs);
        const frames = Math.floor((deltaUs * this.audio.sampleRate) / 1_000_000);
        if (frames > 0) {
          // Consume in bounded blocks of at most 2048 frames
          let remaining = Math.min(frames, this.audio.sampleRate);
          while (remaining > 0) {
            const chunk = Math.min(remaining, 2048);
            this.audio.renderBlock(chunk);
            remaining -= chunk;
          }
          this.lastAudioPumpUs += BigInt(Math.floor((frames * 1_000_000) / this.audio.sampleRate));
        }
      }
    } else {
      this.lastAudioPumpUs = now;
    }

    let earliest: bigint | null = null;
    for (const t of this.timers.values()) {
      if (!t.active) continue;
      if (now >= t.nextDueUs) {
        const elapsed = now - t.lastFiredUs;
        let missed = 0;
        if (t.periodUs > 0n) {
          const overdue = now - t.nextDueUs;
          missed = Number(overdue / t.periodUs);
          t.nextDueUs = t.nextDueUs + t.periodUs * BigInt(missed + 1);
          t.lastFiredUs = now;
        } else {
          t.active = false;
        }
        const payload = new Uint8Array(16);
        const dv = new DataView(payload.buffer);
        dv.setBigUint64(0, elapsed, true);
        dv.setUint32(8, missed >>> 0, true);
        this.events.push({
          serviceId: ServiceId.MICROPIXEL_SERVICE_TIMER,
          eventId: TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED,
          source: t.handle,
          timestampUs: now,
          payload,
        });
      }
      if (t.active) {
        const rem = t.nextDueUs > now ? t.nextDueUs - now : 0n;
        if (earliest === null || rem < earliest) earliest = rem;
      }
    }
    return earliest;
  }

  // ---- Guest memory safety helpers ----
  private memBytes(): Uint8Array {
    if (!this.guestMemory) throw new Error("Guest memory unavailable");
    return new Uint8Array(this.guestMemory.buffer);
  }

  private readGuestSlice(ptr: number, len: number): Uint8Array | null {
    const p = ptr >>> 0;
    const l = len >>> 0;
    const mem = this.memBytes();
    if (l === 0) return new Uint8Array(0);
    if (p === 0 || p + l > mem.byteLength) return null;
    return mem.subarray(p, p + l);
  }

  private writeGuestBytes(ptr: number, data: Uint8Array, capacity: number): number {
    const p = ptr >>> 0;
    const cap = capacity >>> 0;
    if (data.byteLength > cap) return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
    const mem = this.memBytes();
    if (data.byteLength > 0 && (p === 0 || p + data.byteLength > mem.byteLength)) {
      return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
    }
    mem.set(data, p);
    return Status.MICROPIXEL_STATUS_OK;
  }

  private writeGuestU32(ptr: number, value: number): boolean {
    const p = ptr >>> 0;
    const mem = this.memBytes();
    if (p === 0 || p + 4 > mem.byteLength) return false;
    new DataView(mem.buffer, p, 4).setUint32(0, value >>> 0, true);
    return true;
  }

  // ---- 7 Core Imports ----
  private buildImports(useJspi: boolean): WebAssembly.Imports {
    const coreEventWaitSync = (outPtr: number, eventSize: number, timeoutUs: bigint): number => {
      this.recordCheckpoint();
      if (eventSize < EVENT_WIRE_SIZE) {
        return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
      }
      const mem = this.memBytes();
      const p = outPtr >>> 0;
      if (p === 0 || p + eventSize > mem.byteLength) {
        return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
      }

      const uTimeoutUs = BigInt.asUintN(64, timeoutUs);
      const startUs = this.clock.nowUs();
      const infinite = uTimeoutUs === 0xffffffffffffffffn;
      const deadlineUs = infinite ? 0xffffffffffffffffn : startUs + uTimeoutUs;

      while (true) {
        this.waitChannel.pollExternal();
        const nextTimerUs = this.pumpTimers();
        const ev = this.events.pop();
        if (ev) {
          this.onEventPopped(ev);
          this.events.encodeInto(ev, new Uint8Array(this.guestMemory!.buffer, p, EVENT_WIRE_SIZE));
          this.trace.record({
            timestampUs: Number(this.clock.nowUs()),
            kind: "event",
            serviceId: ev.serviceId,
            methodOrEvent: ev.eventId,
            status: Status.MICROPIXEL_STATUS_OK,
          });
          this.recordCheckpoint();
          return Status.MICROPIXEL_STATUS_OK;
        }
        const now = this.clock.nowUs();
        if (!infinite && now >= deadlineUs) {
          return Status.MICROPIXEL_STATUS_TIMEOUT;
        }
        let waitUs = infinite ? 0xffffffffffffffffn : deadlineUs - now;
        if (nextTimerUs !== null && nextTimerUs < waitUs) {
          waitUs = nextTimerUs;
        }
        const waitStart = this.clock.nowUs();
        this.waitChannel.wait(waitUs);
        const waitEnd = this.clock.nowUs();
        this.recordWaitIdle(waitEnd - waitStart, waitEnd);
      }
    };

    const coreEventWaitAsync = async (outPtr: number, eventSize: number, timeoutUs: bigint): Promise<number> => {
      this.recordCheckpoint();
      if (eventSize < EVENT_WIRE_SIZE) {
        return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
      }
      const p = outPtr >>> 0;
      if (p === 0 || p + eventSize > this.memBytes().byteLength) {
        return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
      }

      const uTimeoutUs = BigInt.asUintN(64, timeoutUs);
      const startUs = this.clock.nowUs();
      const infinite = uTimeoutUs === 0xffffffffffffffffn;
      const deadlineUs = infinite ? 0xffffffffffffffffn : startUs + uTimeoutUs;

      while (true) {
        this.waitChannel.pollExternal();
        const nextTimerUs = this.pumpTimers();
        const ev = this.events.pop();
        if (ev) {
          this.onEventPopped(ev);
          this.events.encodeInto(ev, new Uint8Array(this.guestMemory!.buffer, p, EVENT_WIRE_SIZE));
          this.recordCheckpoint();
          return Status.MICROPIXEL_STATUS_OK;
        }
        const now = this.clock.nowUs();
        if (!infinite && now >= deadlineUs) {
          return Status.MICROPIXEL_STATUS_TIMEOUT;
        }
        let waitUs = infinite ? 0xffffffffffffffffn : deadlineUs - now;
        if (nextTimerUs !== null && nextTimerUs < waitUs) {
          waitUs = nextTimerUs;
        }
        const waitStart = this.clock.nowUs();
        await this.waitChannel.wait(waitUs);
        const waitEnd = this.clock.nowUs();
        this.recordWaitIdle(waitEnd - waitStart, waitEnd);
      }
    };

    const wa = WebAssembly as unknown as {
      Suspending?: new (fn: (...args: unknown[]) => Promise<unknown>) => unknown;
    };

    const eventWaitImport =
      useJspi && typeof wa.Suspending === "function"
        ? new wa.Suspending(coreEventWaitAsync as (...args: unknown[]) => Promise<unknown>)
        : coreEventWaitSync;

    return {
      micropixel: {
        abi_version: () => ABI_CONSTANTS.MICROPIXEL_ABI_VERSION >>> 0,

        clock_now: () => this.clock.nowUs(),

        log_write: (level: number, bytesPtr: number, length: number): number => {
          this.recordCheckpoint();
          if (length > ABI_CONSTANTS.MICROPIXEL_ABI_MAX_LOG_BYTES) {
            return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
          }
          const slice = this.readGuestSlice(bytesPtr, length);
          if (slice === null) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
          const text = new TextDecoder().decode(slice);
          this.logs.write("app", level >>> 0, this.appPackage?.appId ?? "", text, Number(this.clock.nowUs()));
          return Status.MICROPIXEL_STATUS_OK;
        },

        event_wait: eventWaitImport as WebAssembly.ImportValue,

        service_open: (
          serviceId: number,
          requiredVersion: number,
          infoOutPtr: number,
          infoCapacity: number,
        ): number => {
          this.recordCheckpoint();
          const st = this.handleServiceOpen(serviceId >>> 0, requiredVersion >>> 0, infoOutPtr >>> 0, infoCapacity >>> 0);
          this.trace.record({
            timestampUs: Number(this.clock.nowUs()),
            kind: "service_open",
            serviceId: serviceId >>> 0,
            methodOrEvent: requiredVersion >>> 0,
            status: st,
          });
          return st;
        },

        service_call: (
          serviceHandle: number,
          methodId: number,
          reqPtr: number,
          reqSize: number,
          respPtr: number,
          respCap: number,
          respSizeOutPtr: number,
        ): number => {
          this.recordCheckpoint();
          const serviceId = this.openedServices.get(serviceHandle >>> 0) ?? 0;
          const st = this.handleServiceCall(
            serviceHandle >>> 0,
            methodId >>> 0,
            reqPtr >>> 0,
            reqSize >>> 0,
            respPtr >>> 0,
            respCap >>> 0,
            respSizeOutPtr >>> 0,
          );
          this.trace.record({
            timestampUs: Number(this.clock.nowUs()),
            kind: "service_call",
            serviceId,
            methodOrEvent: methodId >>> 0,
            status: st,
          });
          this.onServiceCall?.(serviceId, methodId >>> 0);
          return st;
        },

        service_submit: (serviceHandle: number, channelId: number, bytesPtr: number, length: number): number => {
          this.recordCheckpoint();
          const serviceId = this.openedServices.get(serviceHandle >>> 0) ?? 0;
          const st = this.handleServiceSubmit(serviceHandle >>> 0, channelId >>> 0, bytesPtr >>> 0, length >>> 0);
          this.trace.record({
            timestampUs: Number(this.clock.nowUs()),
            kind: "service_submit",
            serviceId,
            methodOrEvent: channelId >>> 0,
            status: st,
          });
          return st;
        },
      },
    };
  }

  private onEventPopped(ev: { serviceId: number; eventId: number; source: number; payload: Uint8Array }): void {
    if (
      ev.serviceId === ServiceId.MICROPIXEL_SERVICE_GRAPHICS &&
      ev.eventId === GraphicsEventId.MICROPIXEL_GRAPHICS_EVENT_SURFACE_RELEASED &&
      this.directSurface &&
      ev.source === this.directSurface.handle
    ) {
      const bufIdx = new DataView(ev.payload.buffer, ev.payload.byteOffset, 16).getUint32(4, true);
      this.directSurface.inFlight.delete(bufIdx);
    }
  }

  private parseHandleRequest(req: Uint8Array): number | null {
    if (req.byteLength !== ABI_STRUCT_SIZES.micropixel_handle_request_t) return null;
    const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
    const size = dv.getUint16(0, true);
    const reserved0 = dv.getUint16(2, true);
    if (size !== req.byteLength || reserved0 !== 0) return null;
    return dv.getUint32(4, true);
  }

  // ---- Service Open ----
  private handleServiceOpen(
    serviceId: number,
    requiredVersion: number,
    infoOutPtr: number,
    infoCapacity: number,
  ): number {
    if (infoCapacity < ABI_STRUCT_SIZES.micropixel_service_info_t) {
      return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
    }

    let major: number = 1;
    let minor: number = 0;
    let flags: number = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL;
    let capabilities = 0n;
    let maxReq = 4096;
    let maxResp = 4096;
    let maxSubmit = 0;

    switch (serviceId) {
      case ServiceId.MICROPIXEL_SERVICE_TIMER:
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_STORAGE:
        maxReq = ABI_CONSTANTS.MICROPIXEL_STORAGE_MAX_VALUE_BYTES + 64;
        maxResp = ABI_CONSTANTS.MICROPIXEL_STORAGE_MAX_VALUE_BYTES;
        break;
      case ServiceId.MICROPIXEL_SERVICE_RESOURCE:
        major = ABI_CONSTANTS.MICROPIXEL_RESOURCE_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_RESOURCE_INTERFACE_MINOR;
        maxReq = 256;
        maxResp = 256;
        break;
      case ServiceId.MICROPIXEL_SERVICE_RANDOM:
        major = ABI_CONSTANTS.MICROPIXEL_RANDOM_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_RANDOM_INTERFACE_MINOR;
        maxResp = ABI_STRUCT_SIZES.micropixel_random_u32_response_t;
        break;
      case ServiceId.MICROPIXEL_SERVICE_SYSTEM:
        major = ABI_CONSTANTS.MICROPIXEL_SYSTEM_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_SYSTEM_INTERFACE_MINOR;
        maxResp = ABI_STRUCT_SIZES.micropixel_system_launch_arguments_response_t;
        break;
      case ServiceId.MICROPIXEL_SERVICE_DEVICES:
        major = ABI_CONSTANTS.MICROPIXEL_DEVICES_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_DEVICES_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_GRAPHICS:
        if (!this.board.display) return Status.MICROPIXEL_STATUS_UNSUPPORTED;
        major = ABI_CONSTANTS.MICROPIXEL_GRAPHICS_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_GRAPHICS_INTERFACE_MINOR;
        flags =
          ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL |
          ServiceFlag.MICROPIXEL_SERVICE_FLAG_SUBMIT |
          ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        capabilities = BigInt(
          GraphicsCapability.MICROPIXEL_GRAPHICS_CAP_RASTER |
            GraphicsCapability.MICROPIXEL_GRAPHICS_CAP_RASTER_POLYGON |
            GraphicsCapability.MICROPIXEL_GRAPHICS_CAP_RASTER_SPRITE_ADDITIVE,
        );
        maxSubmit = MAX_SCENE_BYTES;
        break;
      case ServiceId.MICROPIXEL_SERVICE_INPUT:
        if (!this.board.display && this.board.input.maxTouchPoints === 0 && this.board.input.keys.length === 0) {
          return Status.MICROPIXEL_STATUS_UNSUPPORTED;
        }
        major = ABI_CONSTANTS.MICROPIXEL_INPUT_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_INPUT_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_AUDIO:
        if (!this.board.audio.supported) return Status.MICROPIXEL_STATUS_UNSUPPORTED;
        major = ABI_CONSTANTS.MICROPIXEL_AUDIO_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_AUDIO_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        maxReq = ABI_CONSTANTS.MICROPIXEL_AUDIO_PCM_MAX_WRITE_BYTES;
        break;
      case ServiceId.MICROPIXEL_SERVICE_NETWORK:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
      case ServiceId.MICROPIXEL_SERVICE_SENSORS:
        major = ABI_CONSTANTS.MICROPIXEL_SENSORS_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_SENSORS_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_GPIO:
        major = ABI_CONSTANTS.MICROPIXEL_GPIO_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_GPIO_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_HAPTICS:
        major = ABI_CONSTANTS.MICROPIXEL_HAPTICS_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_HAPTICS_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_POWER:
        major = ABI_CONSTANTS.MICROPIXEL_POWER_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_POWER_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL | ServiceFlag.MICROPIXEL_SERVICE_FLAG_EVENTS;
        break;
      case ServiceId.MICROPIXEL_SERVICE_CAMERA:
        if (!this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_CAMERA).hasCamera()) {
          return Status.MICROPIXEL_STATUS_UNSUPPORTED;
        }
        major = ABI_CONSTANTS.MICROPIXEL_CAMERA_INTERFACE_MAJOR;
        minor = ABI_CONSTANTS.MICROPIXEL_CAMERA_INTERFACE_MINOR;
        flags = ServiceFlag.MICROPIXEL_SERVICE_FLAG_CALL;
        maxReq = ABI_CONSTANTS.MICROPIXEL_CAMERA_MAX_REQUEST_BYTES;
        maxResp = ABI_CONSTANTS.MICROPIXEL_CAMERA_MAX_RESPONSE_BYTES;
        break;
      default:
        return Status.MICROPIXEL_STATUS_NOT_FOUND;
    }

    const reqMajor = (requiredVersion >>> 16) & 0xffff;
    const reqMinor = requiredVersion & 0xffff;
    if (reqMajor !== major || reqMinor > minor) {
      return Status.MICROPIXEL_STATUS_VERSION_MISMATCH;
    }

    const handle = this.nextServiceHandle++;
    this.openedServices.set(handle, serviceId);

    const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_service_info_t);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, out.byteLength, true);
    dv.setUint32(4, serviceId, true);
    dv.setUint32(8, handle, true);
    dv.setUint16(12, major, true);
    dv.setUint16(14, minor, true);
    dv.setUint32(16, flags, true);
    dv.setBigUint64(24, capabilities, true);
    dv.setUint32(32, maxReq, true);
    dv.setUint32(36, maxResp, true);
    dv.setUint32(40, maxSubmit, true);

    return this.writeGuestBytes(infoOutPtr, out, infoCapacity);
  }

  // ---- Service Call Router ----
  private handleServiceCall(
    serviceHandle: number,
    methodId: number,
    reqPtr: number,
    reqSize: number,
    respPtr: number,
    respCap: number,
    respSizeOutPtr: number,
  ): number {
    const serviceId = this.openedServices.get(serviceHandle);
    if (serviceId === undefined) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;

    const req = this.readGuestSlice(reqPtr, reqSize);
    if (req === null) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;

    const reply = (bytes: Uint8Array): number => {
      if (respSizeOutPtr !== 0 && !this.writeGuestU32(respSizeOutPtr, bytes.byteLength)) {
        return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
      }
      if (bytes.byteLength === 0) return Status.MICROPIXEL_STATUS_OK;
      return this.writeGuestBytes(respPtr, bytes, respCap);
    };

    switch (serviceId) {
      case ServiceId.MICROPIXEL_SERVICE_TIMER:
        return this.callTimer(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_STORAGE:
        return this.callStorage(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_RESOURCE:
        return this.callResource(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_RANDOM:
        return this.callRandom(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_SYSTEM:
        return this.callSystem(methodId, reply);
      case ServiceId.MICROPIXEL_SERVICE_DEVICES:
        return this.callDevices(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_GRAPHICS:
        return this.callGraphics(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_INPUT:
        return this.callInput(methodId, reply);
      case ServiceId.MICROPIXEL_SERVICE_AUDIO:
        return this.callAudio(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_SENSORS:
        return this.callSensors(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_GPIO:
        return this.callGpio(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_HAPTICS:
        return this.callHaptics(methodId, req, reply);
      case ServiceId.MICROPIXEL_SERVICE_POWER:
        return this.callPower(methodId, reply);
      case ServiceId.MICROPIXEL_SERVICE_CAMERA:
        return this.callCamera(methodId, req, respPtr, respCap, respSizeOutPtr, reply);
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 1: TIMER ----
  private callTimer(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    switch (method) {
      case TimerMethod.MICROPIXEL_TIMER_METHOD_CREATE: {
        if (this.timers.size >= MAX_TIMERS) return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
        const handle = this.nextTimerHandle++;
        this.timers.set(handle, { handle, active: false, nextDueUs: 0n, periodUs: 0n, lastFiredUs: 0n });
        const out = new Uint8Array(8);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, 8, true);
        dv.setUint32(4, handle, true);
        return reply(out);
      }
      case TimerMethod.MICROPIXEL_TIMER_METHOD_START: {
        if (req.byteLength < 24) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
        const handle = dv.getUint32(4, true);
        const initialDelayUs = dv.getBigUint64(8, true);
        const periodUs = dv.getBigUint64(16, true);
        const slot = this.timers.get(handle);
        if (!slot || (initialDelayUs === 0n && periodUs === 0n)) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const now = this.clock.nowUs();
        slot.active = true;
        slot.lastFiredUs = now;
        slot.nextDueUs = now + (initialDelayUs > 0n ? initialDelayUs : periodUs);
        slot.periodUs = periodUs;
        return reply(new Uint8Array(0));
      }
      case TimerMethod.MICROPIXEL_TIMER_METHOD_CANCEL: {
        const handle = this.parseHandleRequest(req);
        if (handle === null) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const slot = this.timers.get(handle);
        if (!slot) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        slot.active = false;
        this.events.removeWhere(
          (e) =>
            e.serviceId === ServiceId.MICROPIXEL_SERVICE_TIMER &&
            e.eventId === TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED &&
            e.source === handle,
        );
        return reply(new Uint8Array(0));
      }
      case TimerMethod.MICROPIXEL_TIMER_METHOD_DESTROY: {
        const handle = this.parseHandleRequest(req);
        if (handle === null) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        if (!this.timers.delete(handle)) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        this.events.removeWhere(
          (e) =>
            e.serviceId === ServiceId.MICROPIXEL_SERVICE_TIMER &&
            e.eventId === TimerEventId.MICROPIXEL_TIMER_EVENT_EXPIRED &&
            e.source === handle,
        );
        return reply(new Uint8Array(0));
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 2: STORAGE ----
  private callStorage(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    switch (method) {
      case StorageMethod.MICROPIXEL_STORAGE_METHOD_GET: {
        if (req.byteLength < 4) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 4);
        const size = dv.getUint16(0, true);
        const keyLen = dv.getUint16(2, true);
        if (size !== req.byteLength || 4 + keyLen > req.byteLength) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const res = this.kv.get(req.subarray(4, 4 + keyLen));
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        return reply(res.value!);
      }
      case StorageMethod.MICROPIXEL_STORAGE_METHOD_SET: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 8);
        const size = dv.getUint16(0, true);
        const keyLen = dv.getUint16(2, true);
        const valLen = dv.getUint32(4, true);
        if (size !== req.byteLength || 8 + keyLen + valLen !== req.byteLength) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const st = this.kv.set(
          req.subarray(8, 8 + keyLen),
          req.subarray(8 + keyLen, 8 + keyLen + valLen),
          this.clock.nowUs(),
        );
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case StorageMethod.MICROPIXEL_STORAGE_METHOD_REMOVE: {
        if (req.byteLength < 4) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 4);
        const size = dv.getUint16(0, true);
        const keyLen = dv.getUint16(2, true);
        if (size !== req.byteLength || 4 + keyLen > req.byteLength) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = this.kv.remove(req.subarray(4, 4 + keyLen), this.clock.nowUs());
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 3: RESOURCE ----
  private callResource(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    const encodeTextureInfo = (slot: TextureSlot): Uint8Array => {
      const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_texture_info_t);
      const dv = new DataView(out.buffer);
      dv.setUint16(0, out.byteLength, true);
      dv.setUint32(4, slot.handle, true);
      dv.setUint32(8, slot.width, true);
      dv.setUint32(12, slot.height, true);
      dv.setUint32(16, slot.physicalWidth, true);
      dv.setUint32(20, slot.physicalHeight, true);
      dv.setUint32(24, slot.pixelFormat, true);
      dv.setUint32(28, slot.flags, true);
      return out;
    };

    switch (method) {
      case ResourceMethod.MICROPIXEL_RESOURCE_METHOD_TEXTURE_LOAD: {
        if (req.byteLength < 16) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        if (this.textures.size >= MAX_TEXTURES) return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
        const dv = new DataView(req.buffer, req.byteOffset, 16);
        const assetId = dv.getUint32(4, true);
        const scaleNum = dv.getUint32(8, true) || 1;
        const scaleDen = dv.getUint32(12, true) || 1;
        const asset = this.appPackage?.assets.get(assetId);
        if (!asset) return Status.MICROPIXEL_STATUS_NOT_FOUND;

        let decoded: DecodedBitmap | null = null;
        if (this.decodeImage) {
          decoded = this.decodeImage(asset, scaleNum, scaleDen);
        }
        if (!decoded) {
          // Fallback: 1x1 opaque placeholder if no image decoder provided
          decoded = {
            width: asset.width ?? 1,
            height: asset.height ?? 1,
            pixelFormat: PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGRA8888,
            pixels: new Uint8Array((asset.width ?? 1) * (asset.height ?? 1) * 4),
          };
        }
        const handle = this.nextTextureGen++ >>> 0;
        const regSt = this.core.registerTexture(
          handle,
          decoded.width,
          decoded.height,
          decoded.pixelFormat,
          0,
          decoded.pixels,
        );
        if (regSt !== Status.MICROPIXEL_STATUS_OK) return regSt;
        const authoredW = Math.max(1, Math.round((decoded.width * scaleDen) / scaleNum));
        const authoredH = Math.max(1, Math.round((decoded.height * scaleDen) / scaleNum));
        const slot: TextureSlot = {
          handle,
          width: authoredW,
          height: authoredH,
          physicalWidth: decoded.width,
          physicalHeight: decoded.height,
          pixelFormat: decoded.pixelFormat,
          flags: 0,
          pixels: decoded.pixels,
        };
        this.textures.set(handle, slot);
        return reply(encodeTextureInfo(slot));
      }
      case ResourceMethod.MICROPIXEL_RESOURCE_METHOD_TEXTURE_UNLOAD: {
        const handle = this.parseHandleRequest(req);
        if (handle === null) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        if (!this.textures.delete(handle)) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        // Keep texture pixels pinned in core so retained Scene snapshots referencing it keep rendering
        // across patches until the next keyframe/reset (matching GuestContext resource pinning).
        return reply(new Uint8Array(0));
      }
      case ResourceMethod.MICROPIXEL_RESOURCE_METHOD_DYNAMIC_TEXTURE_CREATE: {
        if (req.byteLength < 28) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        if (this.textures.size >= MAX_TEXTURES) return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
        const dv = new DataView(req.buffer, req.byteOffset, 28);
        const width = dv.getUint32(4, true);
        const height = dv.getUint32(8, true);
        const pixelFormat = dv.getUint32(12, true);
        const pixelsPtr = dv.getUint32(16, true);
        const length = dv.getUint32(20, true);
        const pitch = dv.getUint32(24, true);
        const bpp = pixelFormat === PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGRA8888 ? 4 : pixelFormat === PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGR888 ? 3 : pixelFormat === PixelFormat.MICROPIXEL_PIXEL_FORMAT_RGB565 ? 2 : 0;
        if (width === 0 || height === 0 || bpp === 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const tightStride = width * bpp;
        const tightBuf = new Uint8Array(tightStride * height);
        if (pixelsPtr !== 0 || length !== 0 || pitch !== 0) {
          if (pitch < tightStride || pitch * height > length) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
          const src = this.readGuestSlice(pixelsPtr, length);
          if (!src) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
          for (let y = 0; y < height; y++) {
            tightBuf.set(src.subarray(y * pitch, y * pitch + tightStride), y * tightStride);
          }
        }
        const handle = this.nextTextureGen++ >>> 0;
        const st = this.core.registerTexture(
          handle,
          width,
          height,
          pixelFormat,
          TextureFlag.MICROPIXEL_TEXTURE_FLAG_DYNAMIC,
          tightBuf,
        );
        if (st !== Status.MICROPIXEL_STATUS_OK) return st;
        const slot: TextureSlot = {
          handle,
          width,
          height,
          physicalWidth: width,
          physicalHeight: height,
          pixelFormat,
          flags: TextureFlag.MICROPIXEL_TEXTURE_FLAG_DYNAMIC,
          pixels: tightBuf,
        };
        this.textures.set(handle, slot);
        return reply(encodeTextureInfo(slot));
      }
      case ResourceMethod.MICROPIXEL_RESOURCE_METHOD_DYNAMIC_TEXTURE_UPDATE: {
        if (req.byteLength < 36) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        if (this.textures.size >= MAX_TEXTURES) return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
        const dv = new DataView(req.buffer, req.byteOffset, 36);
        const srcHandle = dv.getUint32(4, true);
        const x = dv.getUint32(8, true);
        const y = dv.getUint32(12, true);
        const w = dv.getUint32(16, true);
        const h = dv.getUint32(20, true);
        const pixelsPtr = dv.getUint32(24, true);
        const length = dv.getUint32(28, true);
        const pitch = dv.getUint32(32, true);
        const orig = this.textures.get(srcHandle);
        if (!orig || (orig.flags & TextureFlag.MICROPIXEL_TEXTURE_FLAG_DYNAMIC) === 0) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const bpp = orig.pixelFormat === PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGRA8888 ? 4 : orig.pixelFormat === PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGR888 ? 3 : 2;
        if (w === 0 || h === 0 || x + w > orig.width || y + h > orig.height || pitch < w * bpp || pitch * h > length) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const src = this.readGuestSlice(pixelsPtr, length);
        if (!src) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;

        // Immutable snapshot semantics: clone pixels and assign a new handle
        const nextPixels = new Uint8Array(orig.pixels);
        const dstStride = orig.width * bpp;
        for (let row = 0; row < h; row++) {
          nextPixels.set(
            src.subarray(row * pitch, row * pitch + w * bpp),
            (y + row) * dstStride + x * bpp,
          );
        }
        const newHandle = this.nextTextureGen++ >>> 0;
        const st = this.core.registerTexture(newHandle, orig.width, orig.height, orig.pixelFormat, orig.flags, nextPixels);
        if (st !== Status.MICROPIXEL_STATUS_OK) return st;
        const nextSlot: TextureSlot = { ...orig, handle: newHandle, pixels: nextPixels };
        this.textures.set(newHandle, nextSlot);
        return reply(encodeTextureInfo(nextSlot));
      }
      case ResourceMethod.MICROPIXEL_RESOURCE_METHOD_FONT_LOAD: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const assetId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const asset = this.appPackage?.assets.get(assetId);
        if (!asset) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        const loaded = this.core.loadCbinFont(asset.bytes);
        if (loaded.status !== Status.MICROPIXEL_STATUS_OK || !loaded.info) return loaded.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_font_info_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint32(4, loaded.info.fontHandle, true);
        dv.setUint16(8, loaded.info.fontSize, true);
        dv.setUint16(10, loaded.info.lineHeight, true);
        dv.setInt16(12, loaded.info.ascent, true);
        dv.setInt16(14, loaded.info.descent, true);
        return reply(out);
      }
      case ResourceMethod.MICROPIXEL_RESOURCE_METHOD_FONT_UNLOAD: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const handle = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const st = this.core.unloadFont(handle);
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 4: RANDOM ----
  private callRandom(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    if (method !== RandomMethod.MICROPIXEL_RANDOM_METHOD_GET_U32) {
      return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
    if (req.byteLength !== 0) {
      return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    let val: number;
    if (this.prngState !== null) {
      // xorshift32 for deterministic CI replay
      let x = this.prngState || 0x243f6a88;
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      this.prngState = x >>> 0;
      val = this.prngState;
    } else {
      const tmp = new Uint32Array(1);
      globalThis.crypto.getRandomValues(tmp);
      val = tmp[0];
    }
    const out = new Uint8Array(8);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, 8, true);
    dv.setUint32(4, val >>> 0, true);
    return reply(out);
  }

  // ---- Service 5: SYSTEM ----
  private callSystem(method: number, reply: (b: Uint8Array) => number): number {
    if (method === SystemMethod.MICROPIXEL_SYSTEM_METHOD_GET_LOCALE) {
      const encoded = new TextEncoder().encode(this.locale).subarray(0, ABI_CONSTANTS.MICROPIXEL_LOCALE_TAG_MAX_BYTES);
      const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_system_locale_response_t);
      const dv = new DataView(out.buffer);
      dv.setUint16(0, out.byteLength, true);
      dv.setUint16(2, encoded.byteLength, true);
      out.set(encoded, 4);
      return reply(out);
    }
    if (method === SystemMethod.MICROPIXEL_SYSTEM_METHOD_GET_LAUNCH_ARGUMENTS) {
      const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_system_launch_arguments_response_t);
      const dv = new DataView(out.buffer);
      dv.setUint16(0, out.byteLength, true);
      let count = 0;
      let cursor = 0;
      const enc = new TextEncoder();
      for (const arg of this.launchArguments) {
        if (count >= ABI_CONSTANTS.MICROPIXEL_LAUNCH_ARGUMENT_MAX_COUNT) break;
        const bytes = enc.encode(arg);
        if (cursor + bytes.byteLength + 1 > ABI_CONSTANTS.MICROPIXEL_LAUNCH_ARGUMENT_MAX_BYTES) break;
        dv.setUint16(8 + count * 2, cursor, true);
        out.set(bytes, 40 + cursor);
        out[40 + cursor + bytes.byteLength] = 0;
        cursor += bytes.byteLength + 1;
        count++;
      }
      dv.setUint16(2, count, true);
      dv.setUint16(4, cursor, true);
      return reply(out);
    }
    return Status.MICROPIXEL_STATUS_UNSUPPORTED;
  }

  // ---- Service 6: DEVICES ----
  private callDevices(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    const backend = this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_DEVICES);
    if (method === DevicesMethod.MICROPIXEL_DEVICES_METHOD_LIST) {
      if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
      const dvReq = new DataView(req.buffer, req.byteOffset, 8);
      const kind = dvReq.getUint16(2, true);
      const firstIndex = dvReq.getUint16(4, true);
      const { generation, devices } = backend.listDevices(kind);
      const slice = devices.slice(firstIndex, firstIndex + ABI_CONSTANTS.MICROPIXEL_DEVICES_LIST_PAGE_SIZE);
      const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_devices_list_response_t);
      const dv = new DataView(out.buffer);
      dv.setUint16(0, out.byteLength, true);
      dv.setUint16(2, slice.length, true);
      dv.setUint32(4, generation >>> 0, true);
      dv.setUint16(8, devices.length, true);
      for (let i = 0; i < slice.length; i++) {
        dv.setUint32(12 + i * 4, slice[i].deviceId, true);
      }
      return reply(out);
    }
    if (method === DevicesMethod.MICROPIXEL_DEVICES_METHOD_GET_INFO) {
      if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
      const deviceId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
      const info = backend.getDeviceInfo(deviceId);
      if (!info) return Status.MICROPIXEL_STATUS_NOT_FOUND;
      const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_device_info_t);
      const dv = new DataView(out.buffer);
      const nameBytes = new TextEncoder().encode(info.name).subarray(0, ABI_CONSTANTS.MICROPIXEL_DEVICE_NAME_MAX_BYTES);
      dv.setUint16(0, out.byteLength, true);
      dv.setUint16(2, info.kind, true);
      dv.setUint32(4, info.deviceId, true);
      dv.setUint32(8, info.parentId, true);
      dv.setBigUint64(16, info.capabilities, true);
      dv.setUint16(24, nameBytes.byteLength, true);
      out.set(nameBytes, 28);
      return reply(out);
    }
    return Status.MICROPIXEL_STATUS_UNSUPPORTED;
  }

  // ---- Service 16: GRAPHICS ----
  private emitFrame(dirty: CoreDirtyRect, startUs: bigint): void {
    const endUs = this.clock.nowUs();
    this.lastFrameUs = Number(endUs - startUs);
    this.lastDamageCount = dirty.damageCount;
    if (!dirty.visualChanged || dirty.width === 0 || dirty.height === 0) return;

    this.frameCount++;
    this.fpsWindowFrames++;
    if (this.fpsWindowStartUs === 0n) this.fpsWindowStartUs = endUs;
    const elapsed = endUs - this.fpsWindowStartUs;
    if (elapsed >= 500_000n) {
      this.measuredFps = Math.round((this.fpsWindowFrames * 1_000_000) / Number(elapsed));
      this.fpsWindowFrames = 0;
      this.fpsWindowStartUs = endUs;
    }

    if (this.onFrame) {
      const rgba = this.core.copyDirtyRgba(dirty.x, dirty.y, dirty.width, dirty.height);
      if (rgba) {
        this.onFrame({
          dirty,
          rgba,
          frameCount: this.frameCount,
          frameUs: this.lastFrameUs,
        });
      }
    }
  }

  private callGraphics(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    const disp = this.board.display;
    if (!disp) return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    const nativeFlags =
      (disp.byteSwapped ? SurfaceNativeFlag.MICROPIXEL_SURFACE_NATIVE_RGB565_BYTE_SWAPPED : 0) |
      (disp.directScanout ? SurfaceNativeFlag.MICROPIXEL_SURFACE_NATIVE_DIRECT_SCANOUT : 0);

    switch (method) {
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_GET_INFO: {
        if (req.byteLength !== 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_graphics_info_t);
        const dv = new DataView(out.buffer);
        const fmt =
          disp.pixelFormat === "BGR888"
            ? PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGR888
            : PixelFormat.MICROPIXEL_PIXEL_FORMAT_RGB565;
        dv.setUint16(0, out.byteLength, true);
        dv.setUint32(4, disp.width, true);
        dv.setUint32(8, disp.height, true);
        dv.setUint32(12, fmt, true);
        dv.setUint16(16, disp.safeInset.top, true);
        dv.setUint16(18, disp.safeInset.right, true);
        dv.setUint16(20, disp.safeInset.bottom, true);
        dv.setUint16(22, disp.safeInset.left, true);
        dv.setUint32(24, PixelFormat.MICROPIXEL_PIXEL_FORMAT_RGB565, true); // native DirectSurface format
        dv.setUint32(28, nativeFlags, true);
        dv.setUint16(32, disp.refreshHz, true);
        dv.setUint16(34, MAX_SURFACE_BUFFERS, true);
        dv.setUint16(36, MAX_TEXT_BYTES, true);
        dv.setUint32(40, MAX_SCENE_BYTES, true);
        dv.setUint32(44, MAX_RASTER_BYTES, true);
        return reply(out);
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_MEASURE_TEXT: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 8);
        const size = dv.getUint16(0, true);
        const textLen = dv.getUint16(2, true);
        const fontHandle = dv.getUint32(4, true);
        if (size !== req.byteLength || 8 + textLen !== req.byteLength) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const m = this.core.measureText(fontHandle, req.subarray(8, 8 + textLen));
        if (m.status !== Status.MICROPIXEL_STATUS_OK || !m.metrics) return m.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_text_metrics_t);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, out.byteLength, true);
        odv.setUint32(4, m.metrics.width, true);
        odv.setUint32(8, m.metrics.height, true);
        odv.setInt32(12, m.metrics.baseline, true);
        return reply(out);
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_SURFACE_CREATE: {
        if (req.byteLength !== ABI_STRUCT_SIZES.micropixel_surface_create_request_t) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        if (this.directSurface) return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
        const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
        const reqSize = dv.getUint16(0, true);
        const reserved0 = dv.getUint16(2, true);
        const width = dv.getUint32(4, true);
        const height = dv.getUint32(8, true);
        const pixelFormat = dv.getUint32(12, true);
        const bufferCount = dv.getUint32(16, true);
        const flags = dv.getUint32(20, true);
        if (
          reqSize !== req.byteLength ||
          reserved0 !== 0 ||
          pixelFormat !== PixelFormat.MICROPIXEL_PIXEL_FORMAT_RGB565 ||
          width === 0 ||
          height === 0 ||
          width > disp.width ||
          height > disp.height ||
          disp.width % width !== 0 ||
          disp.height % height !== 0 ||
          bufferCount === 0 ||
          bufferCount > MAX_SURFACE_BUFFERS ||
          (flags & ~SurfaceCreateFlag.MICROPIXEL_SURFACE_CREATE_GUEST_BUFFERS) !== 0
        ) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const isGuestBuf = (flags & SurfaceCreateFlag.MICROPIXEL_SURFACE_CREATE_GUEST_BUFFERS) !== 0;
        if (isGuestBuf && !this.appPackage?.pinnedMemory) {
          return Status.MICROPIXEL_STATUS_UNSUPPORTED;
        }
        // Uniform integer upscale factor (1x, 2x, ...) required for DirectSurface buffers
        const scaleX = disp.width / width;
        const scaleY = disp.height / height;
        if (scaleX !== scaleY) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const st = this.core.createDirectSurface(width, height, bufferCount, flags);
        if (st !== Status.MICROPIXEL_STATUS_OK) return st;
        const handle = this.nextSurfaceHandle++;
        this.directSurface = {
          handle,
          width,
          height,
          bufferCount,
          flags,
          inFlight: new Set(),
          heldScanoutIndex: null,
        };
        this.graphicsMode = "direct_surface";

        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_surface_create_response_t);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, out.byteLength, true);
        odv.setUint32(4, handle, true);
        odv.setUint32(8, PixelFormat.MICROPIXEL_PIXEL_FORMAT_RGB565, true);
        odv.setUint32(12, nativeFlags, true);
        odv.setUint16(16, disp.refreshHz, true);
        return reply(out);
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_SURFACE_PRESENT: {
        if (req.byteLength !== ABI_STRUCT_SIZES.micropixel_surface_present_request_t) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
        const reqSize = dv.getUint16(0, true);
        const reserved0 = dv.getUint16(2, true);
        if (reqSize !== req.byteLength || reserved0 !== 0) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const handle = dv.getUint32(4, true);
        if (!this.directSurface || handle !== this.directSurface.handle) {
          return Status.MICROPIXEL_STATUS_NOT_FOUND;
        }
        const bufferIndex = dv.getUint32(8, true);
        const pixelsPtr = dv.getUint32(12, true);
        const length = dv.getUint32(16, true);
        const pitch = dv.getUint32(20, true);
        const srcW = dv.getUint32(24, true);
        const srcH = dv.getUint32(28, true);
        const flags = dv.getUint32(32, true);
        if (
          bufferIndex >= this.directSurface.bufferCount ||
          (flags & ~SurfacePresentFlag.MICROPIXEL_SURFACE_PRESENT_SCALE_NEAREST) !== 0
        ) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const isGuestBuf = (this.directSurface.flags & SurfaceCreateFlag.MICROPIXEL_SURFACE_CREATE_GUEST_BUFFERS) !== 0;
        if (isGuestBuf) {
          if (
            pixelsPtr % ABI_CONSTANTS.MICROPIXEL_SURFACE_BUFFER_ALIGNMENT !== 0 ||
            srcW === 0 ||
            srcH === 0 ||
            pitch < srcW * 2 ||
            pitch * srcH > length
          ) {
            return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
          }
          if ((flags & SurfacePresentFlag.MICROPIXEL_SURFACE_PRESENT_SCALE_NEAREST) === 0 && (srcW !== disp.width || srcH !== disp.height)) {
            return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
          }
        } else {
          const isScaled = this.directSurface.width !== disp.width || this.directSurface.height !== disp.height;
          if (
            (!isScaled && flags !== 0) ||
            pixelsPtr !== 0 ||
            length !== 0 ||
            srcW !== this.directSurface.width ||
            srcH !== this.directSurface.height ||
            pitch !== srcW * 2
          ) {
            return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
          }
        }
        if (this.directSurface.inFlight.has(bufferIndex)) {
          return Status.MICROPIXEL_STATUS_STALE_STATE;
        }

        const startUs = this.clock.nowUs();
        let res: { status: number; dirty: CoreDirtyRect };
        if (isGuestBuf) {
          const slice = this.readGuestSlice(pixelsPtr, length);
          if (!slice) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
          res = this.core.presentGuestSurface(slice, srcW, srcH, pitch);
        } else {
          res = this.core.presentHostSurface(bufferIndex);
        }
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        this.emitFrame(res.dirty, startUs);

        this.directSurface.inFlight.add(bufferIndex);
        const enqueueRelease = (idx: number) => {
          const evPayload = new Uint8Array(16);
          const edv = new DataView(evPayload.buffer);
          edv.setUint32(0, handle, true);
          edv.setUint32(4, idx, true);
          edv.setBigUint64(8, this.clock.nowUs(), true);
          this.events.push({
            serviceId: ServiceId.MICROPIXEL_SERVICE_GRAPHICS,
            eventId: GraphicsEventId.MICROPIXEL_GRAPHICS_EVENT_SURFACE_RELEASED,
            source: handle,
            timestampUs: this.clock.nowUs(),
            payload: evPayload,
          });
        };

        if (disp.directScanout) {
          // On direct-scanout panels, the previous frame is released when the new frame replaces it
          if (this.directSurface.heldScanoutIndex !== null) {
            enqueueRelease(this.directSurface.heldScanoutIndex);
          }
          this.directSurface.heldScanoutIndex = bufferIndex;
        } else {
          enqueueRelease(bufferIndex);
        }
        return reply(new Uint8Array(0));
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_SURFACE_DESTROY: {
        const handle = this.parseHandleRequest(req);
        if (handle === null) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        if (!this.directSurface || handle !== this.directSurface.handle) {
          return Status.MICROPIXEL_STATUS_NOT_FOUND;
        }
        this.events.removeWhere(
          (e) =>
            e.serviceId === ServiceId.MICROPIXEL_SERVICE_GRAPHICS &&
            e.eventId === GraphicsEventId.MICROPIXEL_GRAPHICS_EVENT_SURFACE_RELEASED &&
            e.source === handle,
        );
        this.directSurface = null;
        this.graphicsMode = "none";
        this.core.destroyDirectSurface();
        return reply(new Uint8Array(0));
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_RASTER_TEXTURE_UPLOAD: {
        if (req.byteLength < 20) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 20);
        const slot = dv.getUint8(2);
        const w = dv.getUint16(4, true);
        const h = dv.getUint16(6, true);
        const layout = dv.getUint16(8, true);
        const pixelsPtr = dv.getUint32(12, true);
        const length = dv.getUint32(16, true);
        const slice = this.readGuestSlice(pixelsPtr, length);
        if (!slice) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
        const st = this.core.uploadRasterTexture(slot, w, h, layout, slice);
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_RASTER_PALETTE_UPLOAD: {
        if (req.byteLength < 16) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 16);
        const slot = dv.getUint8(2);
        const lightLevels = dv.getUint16(4, true);
        const entriesPtr = dv.getUint32(8, true);
        const length = dv.getUint32(12, true);
        const slice = this.readGuestSlice(entriesPtr, length);
        if (!slice) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
        const st = this.core.uploadRasterPalette(slot, lightLevels, slice);
        if (st === Status.MICROPIXEL_STATUS_OK) this.hasRasterPalette = true;
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case GraphicsMethod.MICROPIXEL_GRAPHICS_METHOD_RASTER_WARP_UPLOAD: {
        if (req.byteLength < 20) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 20);
        const slot = dv.getUint8(2);
        const w = dv.getUint16(4, true);
        const h = dv.getUint16(6, true);
        const row0 = dv.getUint16(8, true);
        const rowCount = dv.getUint16(10, true);
        const entriesPtr = dv.getUint32(12, true);
        const length = dv.getUint32(16, true);
        const slice = this.readGuestSlice(entriesPtr, length);
        if (!slice) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
        const st = this.core.uploadRasterWarp(slot, w, h, row0, rowCount, slice);
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service Submit (SCENE / RASTER) ----
  private handleServiceSubmit(serviceHandle: number, channelId: number, bytesPtr: number, length: number): number {
    const serviceId = this.openedServices.get(serviceHandle);
    if (serviceId !== ServiceId.MICROPIXEL_SERVICE_GRAPHICS) {
      return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
    const maxLen =
      channelId === GraphicsChannel.MICROPIXEL_GRAPHICS_CHANNEL_SCENE
        ? MAX_SCENE_BYTES
        : channelId === GraphicsChannel.MICROPIXEL_GRAPHICS_CHANNEL_RASTER
          ? MAX_RASTER_BYTES
          : 0;
    if (maxLen === 0) return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    if (length === 0 || length > maxLen) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;

    const slice = this.readGuestSlice(bytesPtr, length);
    if (!slice) return Status.MICROPIXEL_STATUS_INVALID_MEMORY;

    if (channelId === GraphicsChannel.MICROPIXEL_GRAPHICS_CHANNEL_SCENE) {
      if (this.directSurface) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
      const startUs = this.clock.nowUs();
      const { status, dirty } = this.core.submitScene(slice);
      if (status !== Status.MICROPIXEL_STATUS_OK) {
        if (this.lastSceneSubmitErrorStatus !== status) {
          this.lastSceneSubmitErrorStatus = status;
          const hint =
            status === Status.MICROPIXEL_STATUS_INVALID_ARGUMENT
              ? " (check empty LabelNode text, invalid UTF-8/font/texture handle, or malformed scene geometry)"
              : "";
          this.logs.hostWarn(
            `Scene submit rejected: ${formatStatusCode(status)} (${status})${hint}`,
            Number(this.clock.nowUs()),
          );
        }
        return status;
      }
      this.lastSceneSubmitErrorStatus = 0;
      this.graphicsMode = "scene";
      this.emitFrame(dirty, startUs);
      return Status.MICROPIXEL_STATUS_OK;
    }

    // MICROPIXEL_GRAPHICS_CHANNEL_RASTER
    if (slice.byteLength < ABI_STRUCT_SIZES.micropixel_raster_header_t) {
      return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    if (!this.directSurface) {
      // Palette-dependent records before any palette upload report STALE_STATE; RECT/TEXT report NOT_FOUND
      if (!this.hasRasterPalette && slice.byteLength >= ABI_STRUCT_SIZES.micropixel_raster_header_t + 1) {
        const firstType = slice[ABI_STRUCT_SIZES.micropixel_raster_header_t];
        if (firstType === 1 || firstType === 2 || firstType === 3 || firstType === 6 || firstType === 7 || firstType === 8 || firstType === 9) {
          return Status.MICROPIXEL_STATUS_STALE_STATE;
        }
      }
      return Status.MICROPIXEL_STATUS_NOT_FOUND;
    }
    const dv = new DataView(slice.buffer, slice.byteOffset, 24);
    const surfaceHandle = dv.getUint32(8, true);
    const bufferIdx = dv.getUint32(12, true);
    if (surfaceHandle !== 0 && surfaceHandle !== this.directSurface.handle) {
      return Status.MICROPIXEL_STATUS_NOT_FOUND;
    }
    if (bufferIdx >= this.directSurface.bufferCount) {
      return Status.MICROPIXEL_STATUS_NOT_FOUND;
    }
    if (this.directSurface.inFlight.has(bufferIdx)) {
      return Status.MICROPIXEL_STATUS_STALE_STATE;
    }
    return this.core.submitRaster(bufferIdx, slice);
  }

  // ---- Service 17: INPUT ----
  private callInput(method: number, reply: (b: Uint8Array) => number): number {
    if (method !== InputMethod.MICROPIXEL_INPUT_METHOD_GET_INFO) {
      return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
    const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_input_info_t);
    const dv = new DataView(out.buffer);
    let caps = 0;
    if (this.board.input.hasPressure) caps |= InputCapability.MICROPIXEL_INPUT_CAP_PRESSURE;
    if (this.board.input.keys.length > 0) caps |= InputCapability.MICROPIXEL_INPUT_CAP_KEY_EVENTS;
    if (this.board.input.hasAxisEvents) caps |= InputCapability.MICROPIXEL_INPUT_CAP_AXIS_EVENTS;
    dv.setUint16(0, out.byteLength, true);
    dv.setUint16(2, this.board.input.maxTouchPoints, true);
    dv.setUint32(4, caps, true);
    dv.setUint32(8, this.board.display?.width ?? 0, true);
    dv.setUint32(12, this.board.display?.height ?? 0, true);
    return reply(out);
  }

  // ---- Service 18: AUDIO ----
  private callAudio(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    switch (method) {
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_GET_INFO:
        return reply(this.audio.getInfoStruct());
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_TONE_PLAY: {
        if (req.byteLength < 20) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = this.audio.playTone(req);
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_STOP_ALL:
        this.audio.stopAll();
        return reply(new Uint8Array(0));
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_CLIP_LOAD: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const assetId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const asset = this.appPackage?.assets.get(assetId);
        if (!asset) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        const res = this.audio.loadClip(assetId, asset.bytes);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_audio_clip_info_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint32(4, res.handle!, true);
        dv.setUint32(8, res.format!, true);
        return reply(out);
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_CLIP_UNLOAD: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const handle = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const st = this.audio.unloadClip(handle);
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PLAYBACK_START: {
        if (req.byteLength < 16) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 16);
        const flags = dv.getUint16(2, true);
        const clipHandle = dv.getUint32(4, true);
        const vol = dv.getUint16(8, true);
        const res = this.audio.startPlayback(clipHandle, flags, vol);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(8);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, 8, true);
        odv.setUint32(4, res.handle!, true);
        return reply(out);
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PLAYBACK_PAUSE: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = this.audio.pausePlayback(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PLAYBACK_RESUME: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = this.audio.resumePlayback(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PLAYBACK_SET_VOLUME: {
        if (req.byteLength < 12) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 12);
        const st = this.audio.setPlaybackVolume(dv.getUint32(4, true), dv.getUint16(8, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PLAYBACK_STOP: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = this.audio.stopPlayback(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PLAYBACK_GET_STATE: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const handle = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const res = this.audio.getPlaybackState(handle);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(8);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, 8, true);
        dv.setUint16(2, res.state!, true);
        dv.setUint32(4, handle, true);
        return reply(out);
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PCM_STREAM_OPEN: {
        if (req.byteLength < 20) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 20);
        const vol = dv.getUint16(2, true);
        const sampleRate = dv.getUint32(4, true);
        const channels = dv.getUint16(8, true);
        const flags = dv.getUint16(10, true);
        const capFrames = dv.getUint32(12, true);
        const lowWater = dv.getUint32(16, true);
        const res = this.audio.openPcmStream(sampleRate, channels, vol, flags, capFrames, lowWater);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(16);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, 16, true);
        odv.setUint32(4, res.handle!, true);
        odv.setUint32(8, res.capacityFrames!, true);
        return reply(out);
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PCM_STREAM_WRITE: {
        if (req.byteLength < 12 || req.byteLength > ABI_CONSTANTS.MICROPIXEL_AUDIO_PCM_MAX_WRITE_BYTES) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const dv = new DataView(req.buffer, req.byteOffset, 12);
        const size = dv.getUint16(0, true);
        const handle = dv.getUint32(4, true);
        const frameCount = dv.getUint32(8, true);
        if (size !== req.byteLength) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const res = this.audio.writePcmStream(handle, frameCount, req.subarray(12));
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(12);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, 12, true);
        odv.setUint32(4, res.acceptedFrames!, true);
        odv.setUint32(8, res.freeFrames!, true);
        return reply(out);
      }
      case AudioMethod.MICROPIXEL_AUDIO_METHOD_PCM_STREAM_CLOSE: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = this.audio.closePcmStream(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 20: SENSORS ----
  private callSensors(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    const b = this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_SENSORS);
    switch (method) {
      case SensorsMethod.MICROPIXEL_SENSORS_METHOD_GET_INFO: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const devId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const info = b.getSensorInfo(devId);
        if (!info) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_sensor_info_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint16(2, info.kind, true);
        dv.setUint32(4, info.deviceId, true);
        dv.setUint32(8, info.parentId, true);
        dv.setUint16(12, info.placement, true);
        dv.setUint16(14, info.valueCount, true);
        dv.setUint32(16, info.minIntervalUs, true);
        dv.setUint32(20, info.maxIntervalUs, true);
        return reply(out);
      }
      case SensorsMethod.MICROPIXEL_SENSORS_METHOD_OPEN: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 8);
        const expectedKind = dv.getUint16(2, true);
        const devId = dv.getUint32(4, true);
        const res = b.openSensor(devId, expectedKind);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_sensor_open_response_t);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, out.byteLength, true);
        odv.setUint16(2, res.kind!, true);
        odv.setUint32(4, res.handle!, true);
        odv.setUint32(8, devId, true);
        return reply(out);
      }
      case SensorsMethod.MICROPIXEL_SENSORS_METHOD_READ: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const handle = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const res = b.readSensor(handle);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_sensor_reading_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint16(2, res.kind!, true);
        dv.setUint32(4, handle, true);
        dv.setUint32(8, res.deviceId!, true);
        dv.setBigUint64(16, this.clock.nowUs(), true);
        for (let i = 0; i < 4; i++) dv.setFloat32(24 + i * 4, res.values![i], true);
        return reply(out);
      }
      case SensorsMethod.MICROPIXEL_SENSORS_METHOD_SET_SAMPLE_INTERVAL: {
        if (req.byteLength < 16) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 16);
        const st = b.setSensorInterval(dv.getUint32(4, true), dv.getBigUint64(8, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case SensorsMethod.MICROPIXEL_SENSORS_METHOD_CLOSE: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = b.closeSensor(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 21: GPIO ----
  private callGpio(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    const b = this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_GPIO);
    switch (method) {
      case GpioMethod.MICROPIXEL_GPIO_METHOD_GET_INFO: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const devId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const info = b.getGpioInfo(devId);
        if (!info) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_gpio_info_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint16(2, info.lineNumber, true);
        dv.setUint32(4, info.deviceId, true);
        dv.setUint32(8, info.capabilities, true);
        dv.setUint32(12, info.maxPwmFrequencyHz, true);
        return reply(out);
      }
      case GpioMethod.MICROPIXEL_GPIO_METHOD_OPEN: {
        if (req.byteLength < 20) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 20);
        const mode = dv.getUint16(2, true);
        const devId = dv.getUint32(4, true);
        const pull = dv.getUint16(8, true);
        const edge = dv.getUint16(10, true);
        const initVal = dv.getUint32(12, true);
        const pwmFreq = dv.getUint32(16, true);
        const res = b.openGpio(devId, mode, pull, edge, initVal, pwmFreq);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_gpio_open_response_t);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, out.byteLength, true);
        odv.setUint16(2, mode, true);
        odv.setUint32(4, res.handle!, true);
        odv.setUint32(8, devId, true);
        return reply(out);
      }
      case GpioMethod.MICROPIXEL_GPIO_METHOD_READ: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const handle = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const res = b.readGpio(handle);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(12);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, 12, true);
        dv.setUint32(4, handle, true);
        dv.setUint32(8, res.value!, true);
        return reply(out);
      }
      case GpioMethod.MICROPIXEL_GPIO_METHOD_WRITE: {
        if (req.byteLength < 12) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 12);
        const st = b.writeGpio(dv.getUint32(4, true), dv.getUint32(8, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case GpioMethod.MICROPIXEL_GPIO_METHOD_SET_PWM_DUTY: {
        if (req.byteLength < 12) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 12);
        const st = b.setGpioPwmDuty(dv.getUint32(4, true), dv.getUint32(8, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case GpioMethod.MICROPIXEL_GPIO_METHOD_CLOSE: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = b.closeGpio(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 22: HAPTICS ----
  private callHaptics(method: number, req: Uint8Array, reply: (b: Uint8Array) => number): number {
    const b = this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_HAPTICS);
    switch (method) {
      case HapticsMethod.MICROPIXEL_HAPTICS_METHOD_GET_INFO: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const devId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const info = b.getHapticsInfo(devId);
        if (!info) return Status.MICROPIXEL_STATUS_NOT_FOUND;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_haptics_info_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint32(4, info.deviceId, true);
        dv.setUint32(8, info.capabilities, true);
        dv.setUint32(12, info.maxDurationMs, true);
        return reply(out);
      }
      case HapticsMethod.MICROPIXEL_HAPTICS_METHOD_OPEN: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const devId = new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true);
        const res = b.openHaptics(devId);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(8);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, 8, true);
        dv.setUint32(4, res.handle!, true);
        return reply(out);
      }
      case HapticsMethod.MICROPIXEL_HAPTICS_METHOD_PLAY: {
        if (req.byteLength < 16) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, 16);
        const st = b.playHaptics(dv.getUint32(4, true), dv.getUint16(2, true), dv.getUint32(8, true), this.clock.nowUs());
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case HapticsMethod.MICROPIXEL_HAPTICS_METHOD_STOP: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = b.stopHaptics(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      case HapticsMethod.MICROPIXEL_HAPTICS_METHOD_CLOSE: {
        if (req.byteLength < 8) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = b.closeHaptics(new DataView(req.buffer, req.byteOffset, 8).getUint32(4, true));
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Service 23: POWER ----
  private callPower(method: number, reply: (b: Uint8Array) => number): number {
    if (method !== PowerInfoMethod.MICROPIXEL_POWER_METHOD_GET_INFO) {
      return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
    const info = this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_POWER).getPowerInfo();
    if (!info) return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_power_info_t);
    const dv = new DataView(out.buffer);
    dv.setUint16(0, out.byteLength, true);
    dv.setUint16(2, info.source, true);
    dv.setUint32(4, info.deviceId, true);
    dv.setUint32(8, info.flags, true);
    dv.setUint8(12, info.batteryPercent);
    return reply(out);
  }

  // ---- Service 24: CAMERA ----
  private callCamera(
    method: number,
    req: Uint8Array,
    respPtr: number,
    respCap: number,
    respSizeOutPtr: number,
    reply: (b: Uint8Array) => number,
  ): number {
    const b = this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_CAMERA);
    switch (method) {
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_GET_INFO: {
        if (req.byteLength !== 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const info = b.getCameraInfo();
        if (!info) return Status.MICROPIXEL_STATUS_UNSUPPORTED;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_camera_info_t);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, out.byteLength, true);
        dv.setUint8(2, info.available ? 1 : 0);
        dv.setUint8(3, 0);
        dv.setUint16(4, info.sensorWidth, true);
        dv.setUint16(6, info.sensorHeight, true);
        dv.setUint16(8, info.defaultPreviewWidth, true);
        dv.setUint16(10, info.defaultPreviewHeight, true);
        dv.setUint32(12, 0, true);
        return reply(out);
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_OPEN: {
        if (req.byteLength !== ABI_STRUCT_SIZES.micropixel_camera_open_request_t) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
        const size = dv.getUint16(0, true);
        const reserved0 = dv.getUint16(2, true);
        if (size !== req.byteLength || reserved0 !== 0) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const targetW = dv.getUint16(4, true);
        const targetH = dv.getUint16(6, true);
        const res = b.openCamera(targetW, targetH);
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_camera_open_response_t);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, out.byteLength, true);
        odv.setUint16(2, 0, true);
        odv.setUint16(4, res.width!, true);
        odv.setUint16(6, res.height!, true);
        return reply(out);
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_CAPTURE_FRAME: {
        if (req.byteLength !== ABI_STRUCT_SIZES.micropixel_camera_capture_frame_request_t) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
        const size = dv.getUint16(0, true);
        const reserved0 = dv.getUint16(2, true);
        if (size !== req.byteLength || reserved0 !== 0) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const timeoutMs = dv.getUint32(4, true);
        const res = b.captureCameraFrame(timeoutMs, this.clock.nowUs());
        if (res.status !== Status.MICROPIXEL_STATUS_OK || !res.pixels) return res.status;
        const headerBytes = ABI_STRUCT_SIZES.micropixel_camera_capture_frame_response_t;
        const totalBytes = headerBytes + res.pixels.byteLength;
        if (respCap < totalBytes) {
          if (respSizeOutPtr !== 0) this.writeGuestU32(respSizeOutPtr, 0);
          return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
        }
        const header = new Uint8Array(headerBytes);
        const hdv = new DataView(header.buffer);
        hdv.setUint16(0, headerBytes, true);
        hdv.setUint16(2, res.width!, true);
        hdv.setUint16(4, res.height!, true);
        hdv.setUint16(6, 0, true);
        hdv.setUint32(8, res.pixels.byteLength, true);
        const stHdr = this.writeGuestBytes(respPtr, header, respCap);
        if (stHdr !== Status.MICROPIXEL_STATUS_OK) return stHdr;
        const stPix = this.writeGuestBytes(respPtr + headerBytes, res.pixels, respCap - headerBytes);
        if (stPix !== Status.MICROPIXEL_STATUS_OK) return stPix;
        if (respSizeOutPtr !== 0 && !this.writeGuestU32(respSizeOutPtr, totalBytes)) {
          return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
        }
        return Status.MICROPIXEL_STATUS_OK;
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_CAPTURE_JPEG: {
        if (req.byteLength !== ABI_STRUCT_SIZES.micropixel_camera_capture_jpeg_request_t) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const dv = new DataView(req.buffer, req.byteOffset, req.byteLength);
        const size = dv.getUint16(0, true);
        const targetW = dv.getUint16(2, true);
        const targetH = dv.getUint16(4, true);
        const quality = dv.getUint8(6);
        const reserved0 = dv.getUint8(7);
        const timeoutMs = dv.getUint32(8, true);
        const reserved1 = dv.getUint32(12, true);
        if (size !== req.byteLength || reserved0 !== 0 || reserved1 !== 0) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const res = b.captureCameraJpeg(targetW, targetH, quality, timeoutMs, this.clock.nowUs());
        if (res.status !== Status.MICROPIXEL_STATUS_OK || !res.jpeg) return res.status;
        const headerBytes = ABI_STRUCT_SIZES.micropixel_camera_capture_jpeg_response_t;
        const totalBytes = headerBytes + res.jpeg.byteLength;
        if (respCap < totalBytes) {
          if (respSizeOutPtr !== 0) this.writeGuestU32(respSizeOutPtr, 0);
          return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
        }
        const header = new Uint8Array(headerBytes);
        const hdv = new DataView(header.buffer);
        hdv.setUint16(0, headerBytes, true);
        hdv.setUint16(2, res.width!, true);
        hdv.setUint16(4, res.height!, true);
        hdv.setUint16(6, 0, true);
        hdv.setUint32(8, res.jpeg.byteLength, true);
        const stHdr = this.writeGuestBytes(respPtr, header, respCap);
        if (stHdr !== Status.MICROPIXEL_STATUS_OK) return stHdr;
        const stJpg = this.writeGuestBytes(respPtr + headerBytes, res.jpeg, respCap - headerBytes);
        if (stJpg !== Status.MICROPIXEL_STATUS_OK) return stJpg;
        if (respSizeOutPtr !== 0 && !this.writeGuestU32(respSizeOutPtr, totalBytes)) {
          return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
        }
        return Status.MICROPIXEL_STATUS_OK;
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_CLOSE: {
        if (req.byteLength !== 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        b.closeCamera();
        return reply(new Uint8Array(0));
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_PHOTO_LIST: {
        if (req.byteLength !== 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const res = b.listCameraPhotos();
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const hdrBytes = ABI_STRUCT_SIZES.micropixel_camera_photo_list_response_t;
        const metaBytes = ABI_STRUCT_SIZES.micropixel_camera_photo_meta_t;
        const maxFit = Math.max(0, Math.floor((respCap - hdrBytes) / metaBytes));
        const count = Math.min(res.photos.length, maxFit);
        const out = new Uint8Array(hdrBytes + count * metaBytes);
        const dv = new DataView(out.buffer);
        dv.setUint16(0, hdrBytes, true);
        dv.setUint16(2, count, true);
        dv.setUint16(4, res.capacity, true);
        dv.setUint8(6, res.onRemovableSd ? 1 : 0);
        dv.setUint8(7, 0);
        for (let i = 0; i < count; i++) {
          const p = res.photos[i];
          const off = hdrBytes + i * metaBytes;
          dv.setUint32(off + 0, p.photoId, true);
          dv.setUint16(off + 4, p.jpegWidth, true);
          dv.setUint16(off + 6, p.jpegHeight, true);
          dv.setUint32(off + 8, p.jpegBytes, true);
          dv.setUint16(off + 12, p.thumbWidth, true);
          dv.setUint16(off + 14, p.thumbHeight, true);
          dv.setUint32(off + 16, p.thumbBytes, true);
          dv.setUint8(off + 20, p.filterId);
          dv.setUint8(off + 21, p.flags);
          dv.setUint16(off + 22, 0, true);
          dv.setBigUint64(off + 24, p.createdUnixS, true);
        }
        return reply(out);
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_PHOTO_SAVE: {
        const hdrBytes = ABI_STRUCT_SIZES.micropixel_camera_photo_save_request_t;
        if (req.byteLength < hdrBytes) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, hdrBytes);
        const size = dv.getUint16(0, true);
        const jpegWidth = dv.getUint16(2, true);
        const jpegHeight = dv.getUint16(4, true);
        const thumbWidth = dv.getUint16(6, true);
        const thumbHeight = dv.getUint16(8, true);
        const filterId = dv.getUint8(10);
        const flags = dv.getUint8(11);
        const thumbBytes = dv.getUint32(12, true);
        const jpegBytes = dv.getUint32(16, true);
        const reserved0 = dv.getUint32(20, true);
        if (size !== hdrBytes || reserved0 !== 0 || hdrBytes + thumbBytes + jpegBytes !== req.byteLength) {
          return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        }
        const thumb = req.subarray(hdrBytes, hdrBytes + thumbBytes);
        const jpeg = req.subarray(hdrBytes + thumbBytes, hdrBytes + thumbBytes + jpegBytes);
        const res = b.saveCameraPhoto({
          jpegWidth,
          jpegHeight,
          thumbWidth,
          thumbHeight,
          filterId,
          flags,
          thumb,
          jpeg,
        });
        if (res.status !== Status.MICROPIXEL_STATUS_OK) return res.status;
        const out = new Uint8Array(ABI_STRUCT_SIZES.micropixel_camera_photo_save_response_t);
        const odv = new DataView(out.buffer);
        odv.setUint16(0, out.byteLength, true);
        odv.setUint8(2, res.onRemovableSd ? 1 : 0);
        odv.setUint8(3, 0);
        odv.setUint32(4, res.photoId!, true);
        return reply(out);
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_PHOTO_READ: {
        const reqBytes = ABI_STRUCT_SIZES.micropixel_camera_photo_read_request_t;
        if (req.byteLength !== reqBytes) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, reqBytes);
        const size = dv.getUint16(0, true);
        const part = dv.getUint8(2);
        const reserved0 = dv.getUint8(3);
        const photoId = dv.getUint32(4, true);
        if (size !== reqBytes || reserved0 !== 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const res = b.readCameraPhoto(photoId, part);
        if (res.status !== Status.MICROPIXEL_STATUS_OK || !res.data) return res.status;
        const hdrBytes = ABI_STRUCT_SIZES.micropixel_camera_photo_read_response_t;
        const totalBytes = hdrBytes + res.data.byteLength;
        if (respCap < totalBytes) {
          if (respSizeOutPtr !== 0) this.writeGuestU32(respSizeOutPtr, 0);
          return Status.MICROPIXEL_STATUS_BUFFER_TOO_SMALL;
        }
        const hdr = new Uint8Array(hdrBytes);
        const hdv = new DataView(hdr.buffer);
        hdv.setUint16(0, hdrBytes, true);
        hdv.setUint16(2, res.width!, true);
        hdv.setUint16(4, res.height!, true);
        hdv.setUint8(6, res.part!);
        hdv.setUint8(7, 0);
        hdv.setUint32(8, res.data.byteLength, true);
        const stH = this.writeGuestBytes(respPtr, hdr, respCap);
        if (stH !== Status.MICROPIXEL_STATUS_OK) return stH;
        const stD = this.writeGuestBytes(respPtr + hdrBytes, res.data, respCap - hdrBytes);
        if (stD !== Status.MICROPIXEL_STATUS_OK) return stD;
        if (respSizeOutPtr !== 0 && !this.writeGuestU32(respSizeOutPtr, totalBytes)) {
          return Status.MICROPIXEL_STATUS_INVALID_MEMORY;
        }
        return Status.MICROPIXEL_STATUS_OK;
      }
      case CameraMethod.MICROPIXEL_CAMERA_METHOD_PHOTO_DELETE: {
        const reqBytes = ABI_STRUCT_SIZES.micropixel_camera_photo_delete_request_t;
        if (req.byteLength !== reqBytes) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const dv = new DataView(req.buffer, req.byteOffset, reqBytes);
        const size = dv.getUint16(0, true);
        const reserved0 = dv.getUint16(2, true);
        const photoId = dv.getUint32(4, true);
        if (size !== reqBytes || reserved0 !== 0) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
        const st = b.deleteCameraPhoto(photoId);
        return st === Status.MICROPIXEL_STATUS_OK ? reply(new Uint8Array(0)) : st;
      }
      default:
        return Status.MICROPIXEL_STATUS_UNSUPPORTED;
    }
  }

  // ---- Launch & Run Guest App ----
  async runApp(pkg: LoadedAppPackage): Promise<{ exitCode: number; diagnostic: AppDiagnostic | null }> {
    this.appPackage = pkg;
    this.stopRequested = false;
    this.lastDiagnostic = null;
    this.openedServices.clear();
    this.timers.clear();
    this.textures.clear();
    this.directSurface = null;
    this.events.clear();
    this.frameCount = 0;
    this.lastSceneSubmitErrorStatus = 0;
    this.watchdogPeakMs = 0;
    this.clock.reset();
    this.lastCheckpointUs = this.clock.nowUs();
    this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_CAMERA).closeCamera();
    if (this.board.display) {
      this.core.reset();
    }

    const validation = validateGuestWasm(pkg.wasmBytes, {
      maxLinearMemoryBytes: this.maxLinearMemoryBytes,
      requirePinnedMemory: pkg.pinnedMemory,
    });
    if (!validation.ok || !validation.module) {
      const diag: AppDiagnostic = {
        appId: pkg.appId,
        phase: "validate",
        code: validation.errorCode ?? "invalid_wasm",
        detail: validation.errorDetail ?? "Guest module validation failed",
      };
      this.setDiagnostic(diag);
      this.setLifecycle("failed");
      this.logs.hostError(`Validation failed (${diag.code}): ${diag.detail}`, Number(this.clock.nowUs()));
      return { exitCode: -1, diagnostic: diag };
    }

    const useJspi = this.waitChannel.mode === "jspi";
    const imports = this.buildImports(useJspi);

    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(validation.module, imports);
    } catch (err) {
      const diag: AppDiagnostic = {
        appId: pkg.appId,
        phase: "load",
        code: "wasm_instantiate_failed",
        detail: err instanceof Error ? err.message : String(err),
      };
      this.setDiagnostic(diag);
      this.setLifecycle("failed");
      return { exitCode: -1, diagnostic: diag };
    }

    this.guestMemory = instance.exports.memory as WebAssembly.Memory;
    const rawStart = instance.exports.__micropixel_start as () => number;

    this.setLifecycle("running");
    this.waitChannel.leaveBlocking();
    try {
      let exitCode: number;
      if (useJspi) {
        const wa = WebAssembly as unknown as {
          promising: (fn: () => number) => () => Promise<number>;
        };
        const promisingStart = wa.promising(rawStart);
        exitCode = await promisingStart();
      } else {
        exitCode = rawStart();
      }
      this.waitChannel.setIdle();

      if (exitCode === 0) {
        this.setLifecycle("stopped");
        return { exitCode: 0, diagnostic: null };
      }
      const diag: AppDiagnostic = {
        appId: pkg.appId,
        phase: "exit",
        code: "non_zero_exit",
        detail: `Guest exited with code ${exitCode}`,
        exitCode,
      };
      this.setDiagnostic(diag);
      this.setLifecycle("failed");
      return { exitCode, diagnostic: diag };
    } catch (err) {
      this.waitChannel.setIdle();
      const message = err instanceof Error ? err.message : String(err);
      const isTrap = err instanceof WebAssembly.RuntimeError;
      const diag: AppDiagnostic = {
        appId: pkg.appId,
        phase: "runtime",
        code: isTrap ? "wasm_trap" : "host_runtime_error",
        detail: message,
      };
      this.setDiagnostic(diag);
      this.setLifecycle("failed");
      this.logs.hostError(`Guest trapped (${diag.code}): ${message}`, Number(this.clock.nowUs()));
      return { exitCode: -1, diagnostic: diag };
    } finally {
      this.peripherals.forService(ServiceId.MICROPIXEL_SERVICE_CAMERA).closeCamera();
    }
  }
}

export { encodeInterfaceVersion };
