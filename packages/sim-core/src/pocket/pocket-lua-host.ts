// SPDX-License-Identifier: Apache-2.0
// Isomorphic host runtime for Seeed XIAO Pocket Lua (.ccapp / CCLP) apps
// powered by the same Lua 5.4.9 sandbox (pocket-lua.wasm) as XIAO Pocket firmware.

import { type LoadedPocketLuaApp } from "./ccapp.js";
import {
  type CcuiImageBlob,
  type CcuiNode,
  type CcuiViewportMapping,
  computeViewportMapping,
  renderCcuiToRgba,
} from "./ccui.js";

export interface PocketImuSample {
  axG: number;
  ayG: number;
  azG: number;
  gxDps: number;
  gyDps: number;
  gzDps: number;
}

export interface PocketLuaHostCallbacks {
  onFrame?: (rgba: Uint8Array, width: number, height: number, tree: CcuiNode) => void;
  onLog?: (level: number, message: string) => void;
  onTone?: (freqHz: number, durationMs: number) => void;
  onError?: (stage: string, message: string) => void;
  getImu?: () => PocketImuSample;
  getBattery?: () => { percent: number; charging: boolean; mv: number };
  isWifiConnected?: () => boolean;
}

export interface PocketLuaHostOptions {
  boardId: string;
  physicalWidth: number;
  physicalHeight: number;
  viewportMode?: "auto" | "compat480" | "native";
  callbacks?: PocketLuaHostCallbacks;
}

interface ActiveTimer {
  id: number;
  periodMs: number;
  nextMs: number;
}

interface PendingCapResponse {
  correlation: number;
  capability: string;
  method: number;
  status: number;
  data: Uint8Array;
  telemetry?: boolean;
}

interface BlobEntry {
  handle: number;
  kind: number; // 0=bytes, 1=rgb565, 2=audio, 4=rgb565_image
  bytes: Uint8Array;
  first: number;
  second: number;
  rgba?: Uint8Array;
}

interface PocketLuaExports {
  memory: WebAssembly.Memory;
  _initialize: () => void;
  pl_alloc: (size: number) => number;
  pl_free: (ptr: number) => void;
  pl_load_cclp: (ptr: number, len: number) => number;
  pl_call: (namePtr: number, reqPtr: number, reqLen: number) => number;
  pl_unload: () => void;
  pl_last_error_ptr: () => number;
  pl_last_error_len: () => number;
  pl_heap_used: () => number;
  pl_heap_peak: () => number;
}

const ENC = new TextEncoder();
const DEC = new TextDecoder();

const D1001_SUPPORTED_CAPS = new Set([
  "display.surface@1",
  "network.status@1",
  "environment@2",
  "power.status@1",
  "clock@1",
  "storage.kv@1",
  "storage.fs@1",
  "storage.sd@1",
  "data.blob@1",
  "imu.sample@1",
  "audio.playback@1",
  "audio.record@1",
  "rtc.time@1",
  "device.status@1",
  "input.gestures@1",
  "input.buttons@1",
  "device.capabilities@1",
  "network.http@1",
]);

const POCKET_SUPPORTED_CAPS = new Set([
  ...D1001_SUPPORTED_CAPS,
  "camera.capture@1",
  "sensors.magnetic@1",
  "led.rgb@1",
  "motor.haptic@1",
  "ir.remote@1",
  "ir.learn@1",
  "nfc.card@1",
  "nfc.write@1",
  "storage.media@1",
  "speech.transcribe@1",
  "scan.qr@1",
  "ble.data@1",
  "time.alarm@1",
  "usb.hid@1",
]);

function buildCcev(kind: number, correlation: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(16 + payload.byteLength);
  out.set([0x43, 0x43, 0x45, 0x56], 0); // "CCEV"
  const dv = new DataView(out.buffer);
  dv.setUint16(4, 1, true);
  dv.setUint16(6, kind, true);
  dv.setUint32(8, correlation >>> 0, true);
  dv.setUint32(12, payload.byteLength, true);
  out.set(payload, 16);
  return out;
}

function buildSurfaceSnapshotBytes(width: number, height: number, revision: number): Uint8Array {
  const out = new Uint8Array(10);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, revision >>> 0, true);
  dv.setUint16(4, width, true);
  dv.setUint16(6, height, true);
  out[8] = 1; // color RGB565
  out[9] = 1; // refresh fast
  return out;
}

function buildCapSnapshotEvent(capability: string, data: Uint8Array): Uint8Array {
  const capBytes = ENC.encode(capability);
  const payload = new Uint8Array(4 + capBytes.byteLength + data.byteLength);
  const dv = new DataView(payload.buffer);
  dv.setUint16(0, capBytes.byteLength, true);
  dv.setUint16(2, 0, true);
  payload.set(capBytes, 4);
  payload.set(data, 4 + capBytes.byteLength);
  return buildCcev(3, 0, payload);
}

function buildCapCompletionEvent(resp: PendingCapResponse): Uint8Array {
  const capBytes = ENC.encode(resp.capability);
  const payload = new Uint8Array(8 + capBytes.byteLength + resp.data.byteLength);
  const dv = new DataView(payload.buffer);
  dv.setInt32(0, resp.status, true);
  dv.setUint16(4, capBytes.byteLength, true);
  dv.setUint16(6, resp.method, true);
  payload.set(capBytes, 8);
  payload.set(resp.data, 8 + capBytes.byteLength);
  return buildCcev(resp.telemetry ? 6 : 4, resp.telemetry ? 0 : resp.correlation, payload);
}

export class PocketLuaHost {
  private readonly wasmModule: WebAssembly.Module;
  private instance: WebAssembly.Instance | null = null;
  private exports: PocketLuaExports | null = null;
  private app: LoadedPocketLuaApp | null = null;
  private options: PocketLuaHostOptions;
  private mapping: CcuiViewportMapping;
  private rgbaBuffer: Uint8Array;
  private nowMs = 1000;
  private surfaceRevision = 1;
  private frameCount = 0;
  private renderRequested = false;
  private nextTimerId = 1;
  private timers = new Map<number, ActiveTimer>();
  private pendingResponses: PendingCapResponse[] = [];
  private kvStore = new Map<string, Uint8Array>();
  private fsStore = new Map<string, Uint8Array>();
  private fsStaging: { name: string; buf: Uint8Array } | null = null;
  private blobs = new Map<number, BlobEntry>();
  private nextBlobHandle = 1;
  private imuSubIntervalMs = 0;
  private imuNextSampleMs = 0;
  private lastCcuiBytes: Uint8Array | null = null;
  private lastTree: CcuiNode | null = null;
  private lastError = "";
  private active = false;
  private pointerDown = false;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private pointerCurX = 0;
  private pointerCurY = 0;

  constructor(wasmModuleOrBytes: WebAssembly.Module | Uint8Array, options: PocketLuaHostOptions) {
    this.wasmModule =
      wasmModuleOrBytes instanceof WebAssembly.Module
        ? wasmModuleOrBytes
        : new WebAssembly.Module(wasmModuleOrBytes as BufferSource);
    this.options = options;
    this.mapping = computeViewportMapping(
      options.physicalWidth,
      options.physicalHeight,
      this.resolveViewportMode("square", ["pocket"]),
    );
    this.rgbaBuffer = new Uint8Array(options.physicalWidth * options.physicalHeight * 4);
  }

  get viewport(): CcuiViewportMapping {
    return this.mapping;
  }

  get framebuffer(): Uint8Array {
    return this.rgbaBuffer;
  }

  get framesRendered(): number {
    return this.frameCount;
  }

  get error(): string {
    return this.lastError;
  }

  get isRunning(): boolean {
    return this.active;
  }

  get loadedApp(): LoadedPocketLuaApp | null {
    return this.app;
  }

  get lastRenderedTree(): CcuiNode | null {
    return this.lastTree;
  }

  get lastCcui(): Uint8Array | null {
    return this.lastCcuiBytes;
  }

  get heapUsed(): number {
    return this.exports ? this.exports.pl_heap_used() : 0;
  }

  get heapPeak(): number {
    return this.exports ? this.exports.pl_heap_peak() : 0;
  }

  private resolveViewportMode(
    appSurface: LoadedPocketLuaApp["surface"],
    targets: string[],
  ): "compat480" | "native" {
    if (this.options.viewportMode === "native") return "native";
    if (this.options.viewportMode === "compat480") return "compat480";
    if (this.options.physicalWidth === 480 && this.options.physicalHeight === 480) return "native";
    const nativeD1001 = appSurface === "portrait" || targets.includes("d1001") || targets.includes("reterminal-d1001");
    return nativeD1001 ? "native" : "compat480";
  }

  private supportedCapabilities(): Set<string> {
    return this.options.boardId === "xiao-pocket" ? POCKET_SUPPORTED_CAPS : D1001_SUPPORTED_CAPS;
  }

  loadApp(app: LoadedPocketLuaApp): void {
    this.unload();
    this.app = app;
    this.mapping = computeViewportMapping(
      this.options.physicalWidth,
      this.options.physicalHeight,
      this.resolveViewportMode(app.surface, app.targets),
    );
    this.rgbaBuffer = new Uint8Array(this.options.physicalWidth * this.options.physicalHeight * 4);

    const wasiStub = new Proxy({}, { get: () => () => 0 });
    const env = {
      pocket_lua_now_ms: () => BigInt(Math.floor(this.nowMs)),
      pocket_lua_host_call: (op: number, reqPtr: number, reqLen: number, respPtr: number, respCap: number) =>
        this.handleHostCall(op, reqPtr, reqLen, respPtr, respCap),
    };
    this.instance = new WebAssembly.Instance(this.wasmModule, {
      wasi_snapshot_preview1: wasiStub,
      env,
    });
    this.exports = this.instance.exports as unknown as PocketLuaExports;
    this.exports._initialize();

    const cclp = app.cclpBytes;
    const ptr = this.exports.pl_alloc(cclp.byteLength);
    new Uint8Array(this.exports.memory.buffer, ptr, cclp.byteLength).set(cclp);
    const rc = this.exports.pl_load_cclp(ptr, cclp.byteLength);
    this.exports.pl_free(ptr);
    if (rc !== 0) {
      const err = this.readWasmError();
      this.lastError = err || `pl_load_cclp failed (${rc})`;
      this.options.callbacks?.onError?.("load", this.lastError);
      throw new Error(this.lastError);
    }

    this.active = true;
    this.surfaceRevision = 1;
    const snap = buildSurfaceSnapshotBytes(this.mapping.logicalWidth, this.mapping.logicalHeight, this.surfaceRevision);
    const initEv = buildCapSnapshotEvent("display.surface@1", snap);
    this.callLuaExport("cc_app_init", initEv);
    this.renderRequested = true;
    this.flushEventsAndRender();
  }

  unload(): void {
    if (this.active && this.exports) {
      try {
        this.callLuaExport("cc_app_deinit", null);
      } catch {
        // Ignore deinit errors during teardown
      }
      this.exports.pl_unload();
    }
    this.active = false;
    this.instance = null;
    this.exports = null;
    this.app = null;
    this.timers.clear();
    this.pendingResponses.length = 0;
    this.blobs.clear();
    this.imuSubIntervalMs = 0;
    this.renderRequested = false;
    this.lastError = "";
  }

  setViewportMode(mode: "auto" | "compat480" | "native"): void {
    this.options.viewportMode = mode;
    if (!this.app || !this.active) return;
    const next = computeViewportMapping(
      this.options.physicalWidth,
      this.options.physicalHeight,
      this.resolveViewportMode(this.app.surface, this.app.targets),
    );
    if (
      next.logicalWidth !== this.mapping.logicalWidth ||
      next.logicalHeight !== this.mapping.logicalHeight ||
      next.compatCentered !== this.mapping.compatCentered
    ) {
      this.mapping = next;
      this.surfaceRevision++;
      const snap = buildSurfaceSnapshotBytes(next.logicalWidth, next.logicalHeight, this.surfaceRevision);
      this.callLuaExport("cc_app_event", buildCapSnapshotEvent("display.surface@1", snap));
      this.renderRequested = true;
      this.flushEventsAndRender();
    }
  }

  step(deltaMs: number): void {
    if (!this.active) return;
    this.nowMs += Math.max(0, deltaMs);

    // Fire due timers
    const dueIds: number[] = [];
    for (const timer of this.timers.values()) {
      if (this.nowMs >= timer.nextMs) {
        dueIds.push(timer.id);
      }
    }
    for (const id of dueIds) {
      const timer = this.timers.get(id);
      if (!timer) continue;
      if (timer.periodMs > 0) {
        timer.nextMs = this.nowMs + timer.periodMs;
      } else {
        this.timers.delete(id);
      }
      const payload = new Uint8Array(4);
      new DataView(payload.buffer).setUint32(0, id, true);
      this.callLuaExport("cc_app_event", buildCcev(1, 0, payload));
      if (!this.active) return;
    }

    // Fire IMU telemetry subscription if active
    if (this.imuSubIntervalMs > 0 && this.nowMs >= this.imuNextSampleMs) {
      this.imuNextSampleMs = this.nowMs + this.imuSubIntervalMs;
      this.pendingResponses.push({
        correlation: 0,
        capability: "imu.sample@1",
        method: 3,
        status: 0,
        data: this.encodeImuSample(),
        telemetry: true,
      });
    }

    this.flushEventsAndRender();
  }

  mapPhysicalToLogical(physX: number, physY: number): { x: number; y: number; inside: boolean } {
    if (!this.mapping.compatCentered) {
      const x = Math.max(0, Math.min(this.mapping.logicalWidth - 1, Math.round(physX)));
      const y = Math.max(0, Math.min(this.mapping.logicalHeight - 1, Math.round(physY)));
      return { x, y, inside: true };
    }
    const rx = physX - this.mapping.offsetX;
    const ry = physY - this.mapping.offsetY;
    const inside = rx >= 0 && ry >= 0 && rx < this.mapping.drawWidth && ry < this.mapping.drawHeight;
    const x = Math.max(
      0,
      Math.min(this.mapping.logicalWidth - 1, Math.round((rx * this.mapping.logicalWidth) / this.mapping.drawWidth)),
    );
    const y = Math.max(
      0,
      Math.min(this.mapping.logicalHeight - 1, Math.round((ry * this.mapping.logicalHeight) / this.mapping.drawHeight)),
    );
    return { x, y, inside };
  }

  sendPointerDown(physX: number, physY: number): void {
    if (!this.active) return;
    const pt = this.mapPhysicalToLogical(physX, physY);
    if (!pt.inside) return;
    this.pointerDown = true;
    this.pointerStartX = pt.x;
    this.pointerStartY = pt.y;
    this.pointerCurX = pt.x;
    this.pointerCurY = pt.y;
    this.sendInputEvent(2, 0, pt.x, pt.y);
  }

  sendPointerMove(physX: number, physY: number): void {
    if (!this.active || !this.pointerDown) return;
    const pt = this.mapPhysicalToLogical(physX, physY);
    this.pointerCurX = pt.x;
    this.pointerCurY = pt.y;
    this.sendInputEvent(2, 0, pt.x, pt.y);
  }

  sendPointerUp(physX: number, physY: number): void {
    if (!this.active || !this.pointerDown) return;
    this.pointerDown = false;
    const pt = this.mapPhysicalToLogical(physX, physY);
    const dx = pt.x - this.pointerStartX;
    const dy = pt.y - this.pointerStartY;
    const dist = Math.hypot(dx, dy);
    if (dist >= 36) {
      const code =
        Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 1 : 2) : dy < 0 ? 3 : 4;
      this.sendInputEvent(2, code, pt.x, pt.y);
    } else {
      this.sendInputEvent(1, 0, pt.x, pt.y);
    }
  }

  sendTap(physX: number, physY: number): void {
    if (!this.active) return;
    const pt = this.mapPhysicalToLogical(physX, physY);
    if (!pt.inside) return;
    this.sendInputEvent(1, 0, pt.x, pt.y);
  }

  sendSwipe(direction: "left" | "right" | "up" | "down"): void {
    if (!this.active) return;
    const code = direction === "left" ? 1 : direction === "right" ? 2 : direction === "up" ? 3 : 4;
    this.sendInputEvent(
      2,
      code,
      Math.floor(this.mapping.logicalWidth / 2),
      Math.floor(this.mapping.logicalHeight / 2),
    );
  }

  private sendInputEvent(inputKind: number, code: number, x: number, y: number): void {
    const payload = new Uint8Array(6);
    payload[0] = inputKind;
    payload[1] = code;
    const dv = new DataView(payload.buffer);
    dv.setInt16(2, x, true);
    dv.setInt16(4, y, true);
    this.callLuaExport("cc_app_event", buildCcev(2, 0, payload));
    this.flushEventsAndRender();
  }

  private flushEventsAndRender(): void {
    if (!this.active) return;
    let guard = 0;
    while (this.pendingResponses.length > 0 && guard++ < 32 && this.active) {
      const next = this.pendingResponses.shift()!;
      this.callLuaExport("cc_app_event", buildCapCompletionEvent(next));
    }
    if (this.renderRequested && this.active) {
      this.renderRequested = false;
      this.callLuaExport("cc_app_render", null);
    }
  }

  private callLuaExport(name: string, payload: Uint8Array | null): void {
    if (!this.exports || !this.active) return;
    const nameBytes = ENC.encode(name + "\0");
    const np = this.exports.pl_alloc(nameBytes.byteLength);
    new Uint8Array(this.exports.memory.buffer, np, nameBytes.byteLength).set(nameBytes);
    let bp = 0;
    if (payload && payload.byteLength > 0) {
      bp = this.exports.pl_alloc(payload.byteLength);
      new Uint8Array(this.exports.memory.buffer, bp, payload.byteLength).set(payload);
    }
    const rc = this.exports.pl_call(np, bp, payload ? payload.byteLength : 0);
    this.exports.pl_free(np);
    if (bp) this.exports.pl_free(bp);
    if (rc !== 0) {
      const err = this.readWasmError();
      this.lastError = err || `${name} failed (${rc})`;
      this.active = false;
      this.options.callbacks?.onError?.(name, this.lastError);
    }
  }

  private readWasmError(): string {
    if (!this.exports) return "";
    const ptr = this.exports.pl_last_error_ptr();
    const len = this.exports.pl_last_error_len();
    if (!ptr || !len) return "";
    return DEC.decode(new Uint8Array(this.exports.memory.buffer, ptr, len));
  }

  private handleHostCall(
    op: number,
    reqPtr: number,
    reqLen: number,
    respPtr: number,
    respCap: number,
  ): number {
    if (!this.exports) return -7;
    const mem = new Uint8Array(this.exports.memory.buffer);
    const req = reqLen > 0 ? mem.slice(reqPtr, reqPtr + reqLen) : new Uint8Array(0);
    const reqDv = new DataView(req.buffer, req.byteOffset, req.byteLength);
    const writeU32 = (val: number): number => {
      if (respCap < 4) return -1;
      new DataView(this.exports!.memory.buffer, respPtr, 4).setUint32(0, val >>> 0, true);
      return 4;
    };

    switch (op) {
      case 1: {
        // timer_start(delay_ms, period_ms)
        if (reqLen !== 8) return -1;
        const delayMs = reqDv.getUint32(0, true);
        const periodMs = reqDv.getUint32(4, true);
        const id = this.nextTimerId++;
        this.timers.set(id, { id, periodMs, nextMs: this.nowMs + Math.max(1, delayMs) });
        return writeU32(id);
      }
      case 2: {
        // timer_cancel(timer_id)
        if (reqLen !== 4) return -1;
        this.timers.delete(reqDv.getUint32(0, true));
        return 0;
      }
      case 3: {
        // invalidate
        this.renderRequested = true;
        return 0;
      }
      case 4: {
        // cap_call
        if (reqLen < 12) return -1;
        const idSize = reqDv.getUint16(0, true);
        const method = reqDv.getUint16(4, true);
        const correlation = reqDv.getUint32(8, true);
        if (!idSize || 12 + idSize > reqLen) return -1;
        const capability = DEC.decode(req.subarray(12, 12 + idSize));
        const body = req.subarray(12 + idSize);
        const result = this.handleCapCall(capability, method, body, correlation);
        return writeU32(result);
      }
      case 5:
      case 6:
      case 10:
        return 0;
      case 7: {
        // commit_ui(hint, ccui_bytes)
        if (reqLen < 2) return -1;
        const ccuiBytes = req.slice(1);
        this.lastCcuiBytes = ccuiBytes;
        const tree = renderCcuiToRgba(ccuiBytes, this.mapping, this.rgbaBuffer, (handle) => {
          const blob = this.blobs.get(handle);
          if (!blob || !blob.rgba) return null;
          return { width: blob.first, height: blob.second, rgba: blob.rgba };
        });
        this.lastTree = tree;
        this.frameCount++;
        this.options.callbacks?.onFrame?.(
          this.rgbaBuffer,
          this.options.physicalWidth,
          this.options.physicalHeight,
          tree,
        );
        return writeU32(this.frameCount);
      }
      case 8: {
        // log(level, text)
        if (reqLen < 2) return -1;
        const level = req[0];
        const msg = DEC.decode(req.subarray(1));
        this.options.callbacks?.onLog?.(level, msg);
        return 0;
      }
      case 9: {
        // now_ms
        if (respCap < 8) return -1;
        new DataView(this.exports.memory.buffer, respPtr, 8).setBigUint64(0, BigInt(Math.floor(this.nowMs)), true);
        return 8;
      }
      default:
        return -3;
    }
  }

  private encodeImuSample(): Uint8Array {
    const sample = this.options.callbacks?.getImu?.() ?? {
      axG: 0,
      ayG: 0,
      azG: 1,
      gxDps: 0,
      gyDps: 0,
      gzDps: 0,
    };
    const out = new Uint8Array(28);
    const dv = new DataView(out.buffer);
    dv.setInt16(0, Math.round(sample.axG * 1000), true);
    dv.setInt16(2, Math.round(sample.ayG * 1000), true);
    dv.setInt16(4, Math.round(sample.azG * 1000), true);
    dv.setInt32(6, Math.round(sample.gxDps * 1000), true);
    dv.setInt32(10, Math.round(sample.gyDps * 1000), true);
    dv.setInt32(14, Math.round(sample.gzDps * 1000), true);
    dv.setBigUint64(18, BigInt(Math.floor(this.nowMs * 1000)), true);
    dv.setUint16(26, 0, true);
    return out;
  }

  private handleCapCall(
    capability: string,
    method: number,
    body: Uint8Array,
    correlation: number,
  ): number {
    const respond = (status: number, data: Uint8Array = new Uint8Array(0)) => {
      this.pendingResponses.push({ correlation, capability, method, status, data });
    };
    const bdv = new DataView(body.buffer, body.byteOffset, body.byteLength);

    if (capability === "display.surface@1") {
      if (method === 1) {
        respond(0, buildSurfaceSnapshotBytes(this.mapping.logicalWidth, this.mapping.logicalHeight, this.surfaceRevision));
        return correlation;
      }
      if (method === 2) {
        const out = new Uint8Array(29);
        const dv = new DataView(out.buffer);
        dv.setBigUint64(0, BigInt(Math.floor(this.nowMs)), true);
        dv.setBigUint64(8, BigInt(this.frameCount), true);
        dv.setBigUint64(16, BigInt(this.frameCount), true);
        dv.setUint32(24, this.surfaceRevision, true);
        out[28] = 0;
        respond(0, out);
        return correlation;
      }
    }

    if (capability === "clock@1" && method === 1) {
      const out = new Uint8Array(8);
      new DataView(out.buffer).setBigInt64(0, BigInt(Date.now()), true);
      respond(0, out);
      return correlation;
    }

    if (capability === "power.status@1" && method === 1) {
      const bat = this.options.callbacks?.getBattery?.() ?? { percent: 88, charging: false, mv: 4050 };
      const out = new Uint8Array(8);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 1, true);
      out[4] = bat.percent;
      out[5] = bat.charging ? 1 : 0;
      out[6] = 1;
      respond(0, out);
      return correlation;
    }

    if (capability === "network.status@1" && method === 1) {
      const wifi = this.options.callbacks?.isWifiConnected?.() ?? true;
      const out = new Uint8Array(8);
      new DataView(out.buffer).setUint32(0, 1, true);
      out[4] = wifi ? 2 : 0;
      out[5] = wifi ? 1 : 0;
      out[6] = 1;
      respond(0, out);
      return correlation;
    }

    if (capability === "environment@2" && method === 1) {
      const bat = this.options.callbacks?.getBattery?.() ?? { percent: 88, charging: false, mv: 4050 };
      const wifi = this.options.callbacks?.isWifiConnected?.() ?? true;
      const out = new Uint8Array(28);
      new DataView(out.buffer).setUint32(0, 0x0f, true);
      out[4] = bat.percent;
      out[5] = bat.charging ? 1 : 0;
      out[6] = wifi ? 1 : 0;
      out[7] = 1;
      respond(0, out);
      return correlation;
    }

    if (capability === "storage.kv@1") {
      if (method === 1 && body.byteLength >= 2) {
        const klen = bdv.getUint16(0, true);
        const key = DEC.decode(body.subarray(2, 2 + klen));
        const val = this.kvStore.get(key);
        if (!val) {
          respond(0, new Uint8Array(4));
        } else {
          const out = new Uint8Array(4 + val.byteLength);
          out[0] = 1;
          new DataView(out.buffer).setUint16(2, val.byteLength, true);
          out.set(val, 4);
          respond(0, out);
        }
        return correlation;
      }
      if (method === 2 && body.byteLength >= 4) {
        const klen = bdv.getUint16(0, true);
        const key = DEC.decode(body.subarray(2, 2 + klen));
        const vlen = bdv.getUint16(2 + klen, true);
        const val = body.slice(4 + klen, 4 + klen + vlen);
        this.kvStore.set(key, val);
        respond(0);
        return correlation;
      }
      if (method === 3 && body.byteLength >= 2) {
        const klen = bdv.getUint16(0, true);
        const key = DEC.decode(body.subarray(2, 2 + klen));
        this.kvStore.delete(key);
        respond(0);
        return correlation;
      }
    }

    if (capability === "storage.fs@1") {
      if (method === 1 && body.byteLength >= 5) {
        const nlen = body[0];
        const name = DEC.decode(body.subarray(1, 1 + nlen));
        const size = bdv.getUint32(1 + nlen, true);
        this.fsStaging = { name, buf: new Uint8Array(size) };
        respond(0);
        return correlation;
      }
      if (method === 2 && this.fsStaging && body.byteLength >= 4) {
        const off = bdv.getUint32(0, true);
        this.fsStaging.buf.set(body.subarray(4), off);
        respond(0);
        return correlation;
      }
      if (method === 3 && this.fsStaging) {
        this.fsStore.set(this.fsStaging.name, this.fsStaging.buf);
        this.fsStaging = null;
        respond(0);
        return correlation;
      }
      if (method === 4) {
        this.fsStaging = null;
        respond(0);
        return correlation;
      }
      if (method === 5 && body.byteLength >= 1) {
        const nlen = body[0];
        const name = DEC.decode(body.subarray(1, 1 + nlen));
        const data = this.fsStore.get(name);
        if (!data) {
          respond(-6);
        } else {
          const out = new Uint8Array(4);
          new DataView(out.buffer).setUint32(0, data.byteLength, true);
          respond(0, out);
        }
        return correlation;
      }
      if (method === 6 && body.byteLength >= 5) {
        const nlen = body[0];
        const name = DEC.decode(body.subarray(1, 1 + nlen));
        const off = bdv.getUint32(1 + nlen, true);
        const data = this.fsStore.get(name);
        if (!data) respond(-6);
        else respond(0, data.slice(off, off + 96));
        return correlation;
      }
      if (method === 7 && body.byteLength >= 1) {
        const nlen = body[0];
        const name = DEC.decode(body.subarray(1, 1 + nlen));
        this.fsStore.delete(name);
        respond(0);
        return correlation;
      }
      if (method === 8 && body.byteLength >= 1) {
        const idx = body[0];
        const names = [...this.fsStore.keys()].sort();
        if (idx >= names.length) {
          respond(0);
        } else {
          const name = names[idx];
          const nb = ENC.encode(name);
          const out = new Uint8Array(5 + nb.byteLength);
          new DataView(out.buffer).setUint32(0, this.fsStore.get(name)!.byteLength, true);
          out[4] = nb.byteLength;
          out.set(nb, 5);
          respond(0, out);
        }
        return correlation;
      }
    }

    if (capability === "imu.sample@1") {
      if (method === 1) {
        // availability: available=1, ready=1, active=1, reserved=0
        respond(0, new Uint8Array([1, 1, 1, 0]));
        return correlation;
      }
      if (method === 2) {
        respond(0, this.encodeImuSample());
        return correlation;
      }
      if (method === 3 && body.byteLength >= 2) {
        this.imuSubIntervalMs = Math.max(50, Math.min(1000, bdv.getUint16(0, true)));
        this.imuNextSampleMs = this.nowMs + this.imuSubIntervalMs;
        respond(0);
        return correlation;
      }
      if (method === 4) {
        this.imuSubIntervalMs = 0;
        respond(0);
        return correlation;
      }
    }

    if (capability === "audio.playback@1") {
      if (method === 5 && body.byteLength >= 4) {
        const freq = bdv.getUint16(0, true);
        const dur = bdv.getUint16(2, true);
        this.options.callbacks?.onTone?.(freq, dur);
        respond(0);
        return correlation;
      }
      if (method === 2 || method === 6 || method === 7 || method === 8) {
        if (method === 6 || method === 7) {
          // Synthesize a brief confirmation beep in sim for WAV/PCM blob playback
          this.options.callbacks?.onTone?.(880, 90);
        }
        respond(0);
        return correlation;
      }
    }

    if (capability === "data.blob@1") {
      const encodeBlobInfo = (b: BlobEntry): Uint8Array => {
        const out = new Uint8Array(13);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, b.handle, true);
        dv.setUint32(4, b.bytes.byteLength, true);
        out[8] = b.kind;
        dv.setUint16(9, b.first, true);
        dv.setUint16(11, b.second, true);
        return out;
      };
      if (method === 1 && body.byteLength >= 4) {
        const b = this.blobs.get(bdv.getUint32(0, true));
        if (!b) respond(-6);
        else respond(0, encodeBlobInfo(b));
        return correlation;
      }
      if (method === 2 && body.byteLength >= 8) {
        const b = this.blobs.get(bdv.getUint32(0, true));
        const off = bdv.getUint32(4, true);
        if (!b) respond(-6);
        else respond(0, b.bytes.slice(off, off + 96));
        return correlation;
      }
      if (method === 3 && body.byteLength >= 4) {
        this.blobs.delete(bdv.getUint32(0, true));
        respond(0);
        return correlation;
      }
      if ((method === 5 || method === 6) && this.app) {
        const name = DEC.decode(body);
        const raw = this.app.assets.get(name);
        if (!raw) {
          respond(-6);
        } else {
          const handle = this.nextBlobHandle++;
          if (method === 6) {
            // Simple placeholder decoded 48x48 checkerboard/accent tile if PNG/JPEG decoding isn't synchronous
            const w = 48;
            const h = 48;
            const rgba = new Uint8Array(w * h * 4);
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const idx = (y * w + x) * 4;
                const check = ((x >> 3) ^ (y >> 3)) & 1;
                rgba[idx] = check ? 72 : 42;
                rgba[idx + 1] = check ? 196 : 128;
                rgba[idx + 2] = check ? 168 : 210;
                rgba[idx + 3] = 255;
              }
            }
            const entry: BlobEntry = { handle, kind: 4, bytes: raw, first: w, second: h, rgba };
            this.blobs.set(handle, entry);
            respond(0, encodeBlobInfo(entry));
          } else {
            const entry: BlobEntry = { handle, kind: 0, bytes: raw, first: 0, second: 0 };
            this.blobs.set(handle, entry);
            respond(0, encodeBlobInfo(entry));
          }
        }
        return correlation;
      }
    }

    if (capability === "input.gestures@1") {
      if (method === 1) {
        respond(0, new Uint8Array([0x03]));
        return correlation;
      }
      if (method === 2) {
        respond(0, new Uint8Array([0x07]));
        return correlation;
      }
      if (method === 3) {
        if (this.pointerDown) {
          const out = new Uint8Array(6);
          out[0] = 1;
          out[1] = 0;
          const dv = new DataView(out.buffer);
          dv.setUint16(2, this.pointerCurX, true);
          dv.setUint16(4, this.pointerCurY, true);
          respond(0, out);
        } else {
          respond(0, new Uint8Array([0]));
        }
        return correlation;
      }
    }

    if (capability === "device.capabilities@1" && method === 1) {
      const id = DEC.decode(body);
      const supported = this.supportedCapabilities().has(id) ? 1 : 0;
      const out = new Uint8Array(8);
      out[0] = supported;
      out[1] = supported;
      out[2] = 1;
      out[3] = 0;
      new DataView(out.buffer).setUint32(4, supported ? 0xffff : 0, true);
      respond(0, out);
      return correlation;
    }

    if (capability === "device.status@1" && method === 1) {
      const bat = this.options.callbacks?.getBattery?.() ?? { percent: 88, charging: false, mv: 4050 };
      const wifi = this.options.callbacks?.isWifiConnected?.() ?? true;
      const out = new Uint8Array(20);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, bat.mv, true);
      dv.setUint32(4, 16 * 1024 * 1024, true);
      dv.setInt32(8, 0, true);
      out[12] = wifi ? 1 : 0;
      out[13] = 0;
      out[14] = 0;
      out[15] = 80;
      out[16] = 75;
      out[17] = bat.percent;
      out[18] = bat.charging ? 1 : 0;
      out[19] = 0;
      respond(0, out);
      return correlation;
    }

    if (capability === "rtc.time@1" && method === 1) {
      const d = new Date();
      const out = new Uint8Array(32);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, d.getFullYear(), true);
      dv.setUint32(4, d.getMonth() + 1, true);
      dv.setUint32(8, d.getDate(), true);
      dv.setUint32(12, d.getDay(), true);
      dv.setUint32(16, d.getHours(), true);
      dv.setUint32(20, d.getMinutes(), true);
      dv.setUint32(24, d.getSeconds(), true);
      dv.setUint32(28, 0, true);
      respond(0, out);
      return correlation;
    }

    if (!this.supportedCapabilities().has(capability)) {
      respond(-3); // unsupported on this board
      return correlation;
    }

    respond(0);
    return correlation;
  }
}
