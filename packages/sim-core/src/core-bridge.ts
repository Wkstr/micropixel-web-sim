// SPDX-License-Identifier: Apache-2.0
// TypeScript binding for micropixel-core.wasm (single-source C++23 GuestScene,
// AppSurfaceCompositor, SoftwarePixelCompositor, raster_kernels, FontRegistry, AudioMixer).

import { PixelFormat } from "./abi/generated.js";

export interface CoreDirtyRect {
  visualChanged: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  damageCount: number;
}

export interface CoreFontInfo {
  fontHandle: number;
  fontSize: number;
  lineHeight: number;
  ascent: number;
  descent: number;
}

export interface CoreTextMetrics {
  width: number;
  height: number;
  baseline: number;
}

interface CoreExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  mp_core_alloc(size: number): number;
  mp_core_free(ptr: number): void;
  mp_core_init(
    width: number,
    height: number,
    pixelFormat: number,
    byteSwapped: number,
    fontProfile: number,
  ): number;
  mp_core_reset(): void;
  mp_core_scene_submit(bytesPtr: number, length: number, dirtyOutPtr: number): number;
  mp_core_surface_create(width: number, height: number, bufferCount: number, flags: number): number;
  mp_core_surface_destroy(): number;
  mp_core_raster_upload_texture(
    slot: number,
    width: number,
    height: number,
    layout: number,
    pixelsPtr: number,
    length: number,
  ): number;
  mp_core_raster_upload_palette(
    slot: number,
    lightLevels: number,
    entriesPtr: number,
    lengthBytes: number,
  ): number;
  mp_core_raster_upload_warp(
    slot: number,
    width: number,
    height: number,
    row0: number,
    rowCount: number,
    entriesPtr: number,
    lengthBytes: number,
  ): number;
  mp_core_raster_submit(bufferIdx: number, bytesPtr: number, length: number): number;
  mp_core_surface_present_host(bufferIdx: number, dirtyOutPtr: number): number;
  mp_core_surface_present_guest(
    rgb565Ptr: number,
    srcW: number,
    srcH: number,
    pitch: number,
    dirtyOutPtr: number,
  ): number;
  mp_core_texture_register(
    handle: number,
    width: number,
    height: number,
    pixelFormat: number,
    flags: number,
    pixelsPtr: number,
    length: number,
  ): number;
  mp_core_texture_unregister(handle: number): number;
  mp_core_font_load_cbin(dataPtr: number, length: number, infoOutPtr: number): number;
  mp_core_font_unload(handle: number): number;
  mp_core_font_install_language_ttf(ttfPtr: number, length: number): number;
  mp_core_measure_text(fontHandle: number, utf8Ptr: number, length: number, outPtr: number): number;
  mp_core_copy_dirty_rgba(x: number, y: number, w: number, h: number): number;
  mp_core_copy_full_rgba(): number;
  mp_core_audio_init(sampleRate: number): void;
  mp_core_audio_tone_play(tonePtr: number): number;
  mp_core_audio_stop_all(): void;
  mp_core_audio_set_master_volume(percent: number, muted: number): void;
  mp_core_audio_render_synth(pcmOutPtr: number, frameCount: number): number;
}

export class CoreWasmBridge {
  private readonly exports: CoreExports;
  private readonly dirtyOutPtr: number;
  private readonly metricsOutPtr: number;
  private readonly fontInfoOutPtr: number;
  private readonly toneInPtr: number;
  private scratchPtr = 0;
  private scratchCap = 0;
  private pcmOutPtr = 0;
  private pcmOutFrames = 0;
  public width = 0;
  public height = 0;

  private constructor(instance: WebAssembly.Instance) {
    this.exports = instance.exports as CoreExports;
    this.exports._initialize();
    this.dirtyOutPtr = this.exports.mp_core_alloc(24);
    this.metricsOutPtr = this.exports.mp_core_alloc(16);
    this.fontInfoOutPtr = this.exports.mp_core_alloc(16);
    this.toneInPtr = this.exports.mp_core_alloc(20);
  }

  static instantiate(wasmBytes: Uint8Array | WebAssembly.Module): CoreWasmBridge {
    const mod = wasmBytes instanceof WebAssembly.Module ? wasmBytes : new WebAssembly.Module(wasmBytes as BufferSource);
    const wasiStub = new Proxy(
      {},
      {
        get: () => () => 0,
      },
    );
    const instance = new WebAssembly.Instance(mod, {
      wasi_snapshot_preview1: wasiStub,
    });
    return new CoreWasmBridge(instance);
  }

  private ensureScratch(size: number): number {
    const needed = Math.max(size, 64);
    if (needed > this.scratchCap) {
      if (this.scratchPtr !== 0) {
        this.exports.mp_core_free(this.scratchPtr);
      }
      this.scratchPtr = this.exports.mp_core_alloc(needed);
      this.scratchCap = needed;
    }
    return this.scratchPtr;
  }

  private writeScratch(data: Uint8Array): number {
    const ptr = this.ensureScratch(data.byteLength);
    new Uint8Array(this.exports.memory.buffer, ptr, data.byteLength).set(data);
    return ptr;
  }

  private readDirty(): CoreDirtyRect {
    const dv = new DataView(this.exports.memory.buffer, this.dirtyOutPtr, 24);
    return {
      visualChanged: dv.getUint32(0, true) !== 0,
      x: dv.getUint32(4, true),
      y: dv.getUint32(8, true),
      width: dv.getUint32(12, true),
      height: dv.getUint32(16, true),
      damageCount: dv.getUint32(20, true),
    };
  }

  initDisplay(
    width: number,
    height: number,
    pixelFormat: "RGB565" | "BGR888",
    byteSwapped: boolean,
    fontProfile: number,
  ): boolean {
    const fmt =
      pixelFormat === "BGR888"
        ? PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGR888
        : PixelFormat.MICROPIXEL_PIXEL_FORMAT_RGB565;
    const ok = this.exports.mp_core_init(width, height, fmt, byteSwapped ? 1 : 0, fontProfile);
    if (ok === 1) {
      this.width = width;
      this.height = height;
      return true;
    }
    return false;
  }

  reset(): void {
    this.exports.mp_core_reset();
  }

  submitScene(bytes: Uint8Array): { status: number; dirty: CoreDirtyRect } {
    const ptr = this.writeScratch(bytes);
    const status = this.exports.mp_core_scene_submit(ptr, bytes.byteLength, this.dirtyOutPtr);
    return { status, dirty: this.readDirty() };
  }

  createDirectSurface(width: number, height: number, bufferCount: number, flags: number): number {
    return this.exports.mp_core_surface_create(width, height, bufferCount, flags);
  }

  destroyDirectSurface(): number {
    return this.exports.mp_core_surface_destroy();
  }

  uploadRasterTexture(
    slot: number,
    width: number,
    height: number,
    layout: number,
    pixels: Uint8Array,
  ): number {
    const ptr = this.writeScratch(pixels);
    return this.exports.mp_core_raster_upload_texture(slot, width, height, layout, ptr, pixels.byteLength);
  }

  uploadRasterPalette(slot: number, lightLevels: number, entriesBytes: Uint8Array): number {
    const ptr = this.writeScratch(entriesBytes);
    return this.exports.mp_core_raster_upload_palette(slot, lightLevels, ptr, entriesBytes.byteLength);
  }

  uploadRasterWarp(
    slot: number,
    width: number,
    height: number,
    row0: number,
    rowCount: number,
    entriesBytes: Uint8Array,
  ): number {
    const ptr = this.writeScratch(entriesBytes);
    return this.exports.mp_core_raster_upload_warp(
      slot,
      width,
      height,
      row0,
      rowCount,
      ptr,
      entriesBytes.byteLength,
    );
  }

  submitRaster(bufferIdx: number, bytes: Uint8Array): number {
    const ptr = this.writeScratch(bytes);
    return this.exports.mp_core_raster_submit(bufferIdx, ptr, bytes.byteLength);
  }

  presentHostSurface(bufferIdx: number): { status: number; dirty: CoreDirtyRect } {
    const status = this.exports.mp_core_surface_present_host(bufferIdx, this.dirtyOutPtr);
    return { status, dirty: this.readDirty() };
  }

  presentGuestSurface(
    pixels: Uint8Array,
    srcW: number,
    srcH: number,
    pitch: number,
  ): { status: number; dirty: CoreDirtyRect } {
    const ptr = this.writeScratch(pixels);
    const status = this.exports.mp_core_surface_present_guest(ptr, srcW, srcH, pitch, this.dirtyOutPtr);
    return { status, dirty: this.readDirty() };
  }

  registerTexture(
    handle: number,
    width: number,
    height: number,
    pixelFormat: number,
    flags: number,
    pixels: Uint8Array,
  ): number {
    const ptr = this.writeScratch(pixels);
    return this.exports.mp_core_texture_register(
      handle,
      width,
      height,
      pixelFormat,
      flags,
      ptr,
      pixels.byteLength,
    );
  }

  unregisterTexture(handle: number): number {
    return this.exports.mp_core_texture_unregister(handle);
  }

  loadCbinFont(data: Uint8Array): { status: number; info?: CoreFontInfo } {
    // FontRegistry keeps a pointer into the buffer for the font's lifetime, so allocate dedicated memory.
    const ptr = this.exports.mp_core_alloc(data.byteLength);
    new Uint8Array(this.exports.memory.buffer, ptr, data.byteLength).set(data);
    const status = this.exports.mp_core_font_load_cbin(ptr, data.byteLength, this.fontInfoOutPtr);
    if (status !== 0) {
      this.exports.mp_core_free(ptr);
      return { status };
    }
    const dv = new DataView(this.exports.memory.buffer, this.fontInfoOutPtr, 16);
    return {
      status,
      info: {
        fontHandle: dv.getUint32(4, true),
        fontSize: dv.getUint16(8, true),
        lineHeight: dv.getUint16(10, true),
        ascent: dv.getInt16(12, true),
        descent: dv.getInt16(14, true),
      },
    };
  }

  unloadFont(handle: number): number {
    return this.exports.mp_core_font_unload(handle);
  }

  installLanguageTtf(ttfBytes: Uint8Array | null): number {
    if (!ttfBytes || ttfBytes.byteLength === 0) {
      return this.exports.mp_core_font_install_language_ttf(0, 0);
    }
    const ptr = this.writeScratch(ttfBytes);
    return this.exports.mp_core_font_install_language_ttf(ptr, ttfBytes.byteLength);
  }

  measureText(fontHandle: number, utf8: Uint8Array): { status: number; metrics?: CoreTextMetrics } {
    const ptr = this.writeScratch(utf8);
    const status = this.exports.mp_core_measure_text(fontHandle, ptr, utf8.byteLength, this.metricsOutPtr);
    if (status !== 0) return { status };
    const dv = new DataView(this.exports.memory.buffer, this.metricsOutPtr, 16);
    return {
      status: 0,
      metrics: {
        width: dv.getUint32(4, true),
        height: dv.getUint32(8, true),
        baseline: dv.getInt32(12, true),
      },
    };
  }

  copyDirtyRgba(x: number, y: number, w: number, h: number): Uint8Array | null {
    const ptr = this.exports.mp_core_copy_dirty_rgba(x, y, w, h);
    if (ptr === 0) return null;
    const len = w * h * 4;
    const copy = new Uint8Array(len);
    copy.set(new Uint8Array(this.exports.memory.buffer, ptr, len));
    return copy;
  }

  copyFullRgba(): Uint8Array | null {
    if (this.width === 0 || this.height === 0) return null;
    const ptr = this.exports.mp_core_copy_full_rgba();
    if (ptr === 0) return null;
    const len = this.width * this.height * 4;
    const copy = new Uint8Array(len);
    copy.set(new Uint8Array(this.exports.memory.buffer, ptr, len));
    return copy;
  }

  audioInit(sampleRate: number): void {
    this.exports.mp_core_audio_init(sampleRate);
  }

  audioTonePlay(toneBytes: Uint8Array): number {
    if (toneBytes.byteLength < 20) return -1;
    new Uint8Array(this.exports.memory.buffer, this.toneInPtr, 20).set(toneBytes.subarray(0, 20));
    return this.exports.mp_core_audio_tone_play(this.toneInPtr);
  }

  audioStopAll(): void {
    this.exports.mp_core_audio_stop_all();
  }

  audioSetMasterVolume(percent: number, muted: boolean): void {
    this.exports.mp_core_audio_set_master_volume(percent, muted ? 1 : 0);
  }

  audioRenderSynth(frameCount: number): { active: boolean; samples: Int16Array } {
    if (frameCount > this.pcmOutFrames) {
      if (this.pcmOutPtr !== 0) this.exports.mp_core_free(this.pcmOutPtr);
      this.pcmOutPtr = this.exports.mp_core_alloc(frameCount * 2);
      this.pcmOutFrames = frameCount;
    }
    const active = this.exports.mp_core_audio_render_synth(this.pcmOutPtr, frameCount) !== 0;
    const view = new Int16Array(this.exports.memory.buffer, this.pcmOutPtr, frameCount);
    const out = new Int16Array(frameCount);
    out.set(view);
    return { active, samples: out };
  }
}
