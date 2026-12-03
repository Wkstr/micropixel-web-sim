// SPDX-License-Identifier: Apache-2.0
// TypeScript bridge to artifacts/micropixel-sysui.wasm (LVGL 9.6 + D1001 portrait_800x1280 SquareSystemUi).

export const SYSUI_WIDTH = 800;
export const SYSUI_HEIGHT = 1280;

export const SysUiHostEventType = {
  NONE: 0,
  LAUNCH_APP: 1,
  STOP_APP: 2,
  SUSPEND_TO_HALL: 3,
  SET_BRIGHTNESS: 4,
  SET_VOLUME: 5,
  SET_THEME: 6,
  SET_LOCALE: 7,
  OPEN_STATUS_LAYER: 8,
  CLOSE_STATUS_LAYER: 9,
  POWER_OFF: 10,
  PERF_OVERLAY: 11,
  SET_WIFI: 12,
  SET_AUTO_SLEEP: 13,
  UNINSTALL_APP: 14,
  FORMAT_EXTERNAL_STORAGE: 15,
  LANGUAGE_SELECT: 16,
  LANGUAGE_CONFIRM: 17,
  LANGUAGE_CANCEL: 18,
} as const;

export const SysUiLanguageDownloadState = {
  IDLE: 0,
  DOWNLOADING: 1,
  FAILED: 2,
  APPLYING: 3,
  APP_RUNNING: 4,
  NO_SPACE: 5,
  CHECKING: 6,
  CONFIRM: 7,
  CURRENT: 8,
} as const;

export const SysUiActivePage = {
  HALL: 0,
  FOREGROUND: 1,
  SYSTEM_MENU: 2,
  APPEARANCE: 3,
  SYSTEM_INFO: 4,
  POWER_MANAGEMENT: 5,
  APP_MANAGEMENT: 6,
  WIFI_SETTINGS: 7,
  REMOTE_CONTROL: 8,
} as const;

export const SYSUI_LOCALES = ["en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"] as const;

export interface SysUiHostEvent {
  type: number;
  arg0: number;
  arg1: number;
}

export interface SysUiAppEntry {
  id: string;
  appId: string;
  title: string;
  version: string;
  sizeKib: number;
  externalStorage?: boolean;
}

export interface SysUiDirtyRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SysUiForwardedTouch {
  phase: number;
  id: number;
  x: number;
  y: number;
}

interface SysUiExports {
  memory: WebAssembly.Memory;
  _initialize?: () => void;
  mp_sysui_alloc(size: number): number;
  mp_sysui_free(ptr: number): void;
  mp_sysui_init(): number;
  mp_sysui_set_apps_tsv(ptr: number, len: number): void;
  mp_sysui_set_app_cover_rgb888(
    appIndex: number,
    rgbPtr: number,
    width: number,
    height: number,
    cacheKeyLo: number,
    cacheKeyHi: number,
  ): number;
  mp_sysui_set_running_app(appIndex: number): void;
  mp_sysui_set_status(
    batteryPct: number,
    charging: number,
    brightnessPct: number,
    volumePct: number,
    hour: number,
    minute: number,
    wifiConnected: number,
  ): void;
  mp_sysui_set_locale(localeIdx: number): void;
  mp_sysui_set_theme(mode: number): void;
  mp_sysui_install_language_ttf(ptr: number, len: number): number;
  mp_sysui_set_language_pack_state?(
    sheetOpen: number,
    state: number,
    selectedIdx: number,
    downloadBytes: number,
    requiredBytes: number,
    freeBytes: number,
    progress: number,
  ): void;
  mp_sysui_apply_language_pack?(localeIdx: number, ptr: number, len: number): number;
  mp_sysui_get_language_state?(): number;
  mp_sysui_set_perf_metrics?(fps: number, frameUs: number, linearMemKib: number, frameCount: number): void;
  mp_sysui_set_perf_overlay?(enabled: number): void;
  mp_sysui_is_perf_overlay_enabled?(): number;
  mp_sysui_set_wifi_enabled?(enabled: number, connected: number): void;
  mp_sysui_set_auto_sleep?(enabled: number, timeoutMinutes: number): void;
  mp_sysui_enter_hall(): void;
  mp_sysui_enter_foreground(): void;
  mp_sysui_open_status_layer(): void;
  mp_sysui_close_status_layer(): void;
  mp_sysui_back(): void;
  mp_sysui_inject_touch(phase: number, id: number, x: number, y: number): number;
  mp_sysui_tick(nowMs: number): number;
  mp_sysui_take_dirty_rect(outXywhPtr: number): number;
  mp_sysui_copy_dirty_rgba(x: number, y: number, w: number, h: number): number;
  mp_sysui_copy_full_rgba(): number;
  mp_sysui_poll_host_event(outTriadPtr: number): number;
  mp_sysui_poll_forwarded_touch?(outQuadPtr: number): number;
  mp_sysui_is_status_layer_open(): number;
  mp_sysui_get_active_page(): number;
}

const encoder = new TextEncoder();

export class SysUiWasmBridge {
  private readonly ex: SysUiExports;
  private readonly dirtyRectPtr: number;
  private readonly eventTriadPtr: number;
  private readonly touchQuadPtr: number;

  private constructor(ex: SysUiExports) {
    this.ex = ex;
    this.dirtyRectPtr = ex.mp_sysui_alloc(16);
    this.eventTriadPtr = ex.mp_sysui_alloc(12);
    this.touchQuadPtr = ex.mp_sysui_alloc(16);
  }

  static instantiate(wasmBytes: Uint8Array): SysUiWasmBridge {
    const mod = new WebAssembly.Module(wasmBytes as BufferSource);
    const wasiStub = new Proxy(
      {},
      {
        get: () => () => 0,
      },
    );
    const inst = new WebAssembly.Instance(mod, {
      wasi_snapshot_preview1: wasiStub,
    });
    const ex = inst.exports as unknown as SysUiExports;
    ex._initialize?.();
    if (ex.mp_sysui_init() !== 1) {
      throw new Error("mp_sysui_init() failed");
    }
    return new SysUiWasmBridge(ex);
  }

  private memU8(): Uint8Array {
    return new Uint8Array(this.ex.memory.buffer);
  }

  private memDv(): DataView {
    return new DataView(this.ex.memory.buffer);
  }

  setApps(apps: SysUiAppEntry[]): void {
    const tsv = apps
      .map(
        (a) =>
          `${a.id}\t${a.appId}\t${a.title.replace(/[\t\r\n]+/g, " ")}\t${a.version}\t${Math.max(1, Math.round(a.sizeKib))}\t${a.externalStorage ? "1" : "0"}`,
      )
      .join("\n");
    const bytes = encoder.encode(tsv);
    const ptr = this.ex.mp_sysui_alloc(Math.max(1, bytes.length));
    try {
      this.memU8().set(bytes, ptr);
      this.ex.mp_sysui_set_apps_tsv(ptr, bytes.length);
    } finally {
      this.ex.mp_sysui_free(ptr);
    }
  }

  setAppCoverRgb888(appIndex: number, rgb888: Uint8Array, width: number, height: number, cacheKey: number): boolean {
    const expected = width * height * 3;
    if (rgb888.byteLength < expected) return false;
    const ptr = this.ex.mp_sysui_alloc(expected);
    try {
      this.memU8().set(rgb888.subarray(0, expected), ptr);
      const lo = cacheKey >>> 0;
      const hi = Math.floor(cacheKey / 0x100000000) >>> 0;
      return this.ex.mp_sysui_set_app_cover_rgb888(appIndex, ptr, width, height, lo, hi) === 1;
    } finally {
      this.ex.mp_sysui_free(ptr);
    }
  }

  /** Helper: converts RGBA32 canvas pixels to LVGL BGR888 cover buffer and installs it on a Hall card. */
  setAppCoverFromRgba(appIndex: number, rgba: Uint8Array, width: number, height: number, cacheKey: number): boolean {
    const pxCount = width * height;
    if (rgba.byteLength < pxCount * 4) return false;
    const bgr = new Uint8Array(pxCount * 3);
    for (let i = 0; i < pxCount; i++) {
      // LVGL LV_COLOR_FORMAT_RGB888 on little-endian stores [B, G, R]
      bgr[i * 3 + 0] = rgba[i * 4 + 2];
      bgr[i * 3 + 1] = rgba[i * 4 + 1];
      bgr[i * 3 + 2] = rgba[i * 4 + 0];
    }
    return this.setAppCoverRgb888(appIndex, bgr, width, height, cacheKey);
  }

  setRunningApp(appIndex: number): void {
    this.ex.mp_sysui_set_running_app(appIndex);
  }

  setStatus(opts: {
    batteryPercent: number;
    charging: boolean;
    brightnessPercent: number;
    volumePercent: number;
    hour: number;
    minute: number;
    wifiConnected: boolean;
  }): void {
    this.ex.mp_sysui_set_status(
      opts.batteryPercent,
      opts.charging ? 1 : 0,
      opts.brightnessPercent,
      opts.volumePercent,
      opts.hour,
      opts.minute,
      opts.wifiConnected ? 1 : 0,
    );
  }

  setLocale(localeTag: string): void {
    const idx = SYSUI_LOCALES.indexOf(localeTag as (typeof SYSUI_LOCALES)[number]);
    this.ex.mp_sysui_set_locale(idx >= 0 ? idx : 0);
  }

  setTheme(mode: number): void {
    this.ex.mp_sysui_set_theme(mode);
  }

  installLanguageTtf(ttfBytes: Uint8Array | null): boolean {
    if (!ttfBytes || ttfBytes.byteLength === 0) {
      return this.ex.mp_sysui_install_language_ttf(0, 0) === 1;
    }
    const ptr = this.ex.mp_sysui_alloc(ttfBytes.byteLength);
    try {
      this.memU8().set(ttfBytes, ptr);
      return this.ex.mp_sysui_install_language_ttf(ptr, ttfBytes.byteLength) === 1;
    } finally {
      this.ex.mp_sysui_free(ptr);
    }
  }

  setLanguagePackState(opts: {
    sheetOpen: boolean;
    state: number;
    selectedLocale: string;
    downloadBytes: number;
    requiredBytes: number;
    freeBytes: number;
    progress: number;
  }): void {
    const idx = SYSUI_LOCALES.indexOf(opts.selectedLocale as (typeof SYSUI_LOCALES)[number]);
    this.ex.mp_sysui_set_language_pack_state?.(
      opts.sheetOpen ? 1 : 0,
      opts.state >>> 0,
      (idx >= 0 ? idx : 0) >>> 0,
      Math.max(0, Math.round(opts.downloadBytes)) >>> 0,
      Math.max(0, Math.round(opts.requiredBytes)) >>> 0,
      Math.max(0, Math.round(opts.freeBytes)) >>> 0,
      Math.max(0, Math.min(100, Math.round(opts.progress))) >>> 0,
    );
  }

  applyLanguagePack(localeTag: string, ttfBytes: Uint8Array | null): boolean {
    const idx = SYSUI_LOCALES.indexOf(localeTag as (typeof SYSUI_LOCALES)[number]);
    const localeIdx = idx >= 0 ? idx : 0;
    if (!this.ex.mp_sysui_apply_language_pack) {
      const ok = this.installLanguageTtf(localeIdx === 0 ? null : ttfBytes);
      if (ok) this.setLocale(localeTag);
      return ok;
    }
    if (localeIdx === 0 || !ttfBytes || ttfBytes.byteLength === 0) {
      return this.ex.mp_sysui_apply_language_pack(localeIdx, 0, 0) === 1;
    }
    const ptr = this.ex.mp_sysui_alloc(ttfBytes.byteLength);
    try {
      this.memU8().set(ttfBytes, ptr);
      return this.ex.mp_sysui_apply_language_pack(localeIdx, ptr, ttfBytes.byteLength) === 1;
    } finally {
      this.ex.mp_sysui_free(ptr);
    }
  }

  getLanguageState(): { locale: string; state: number; languageView: boolean; languageSheet: boolean } {
    const raw = this.ex.mp_sysui_get_language_state?.() ?? 0;
    const localeIdx = raw & 0xff;
    return {
      locale: SYSUI_LOCALES[localeIdx] ?? "en",
      state: (raw >>> 8) & 0xff,
      languageView: ((raw >>> 16) & 1) === 1,
      languageSheet: ((raw >>> 17) & 1) === 1,
    };
  }

  setPerfMetrics(opts: { fps: number; frameUs: number; linearMemKib: number; frameCount: number }): void {
    this.ex.mp_sysui_set_perf_metrics?.(
      Math.max(0, Math.round(opts.fps)) >>> 0,
      Math.max(0, Math.round(opts.frameUs)) >>> 0,
      Math.max(0, Math.round(opts.linearMemKib)) >>> 0,
      Math.max(0, Math.round(opts.frameCount)) >>> 0,
    );
  }

  setPerfOverlay(enabled: boolean): void {
    this.ex.mp_sysui_set_perf_overlay?.(enabled ? 1 : 0);
  }

  isPerfOverlayEnabled(): boolean {
    return (this.ex.mp_sysui_is_perf_overlay_enabled?.() ?? 0) === 1;
  }

  setWifiEnabled(enabled: boolean, connected = enabled): void {
    this.ex.mp_sysui_set_wifi_enabled?.(enabled ? 1 : 0, connected ? 1 : 0);
  }

  setAutoSleep(enabled: boolean, timeoutMinutes: number): void {
    this.ex.mp_sysui_set_auto_sleep?.(enabled ? 1 : 0, Math.max(0, Math.round(timeoutMinutes)) >>> 0);
  }

  enterHall(): void {
    this.ex.mp_sysui_enter_hall();
  }

  enterForeground(): void {
    this.ex.mp_sysui_enter_foreground();
  }

  openStatusLayer(): void {
    this.ex.mp_sysui_open_status_layer();
  }

  closeStatusLayer(): void {
    this.ex.mp_sysui_close_status_layer();
  }

  back(): void {
    this.ex.mp_sysui_back();
  }

  isStatusLayerOpen(): boolean {
    return this.ex.mp_sysui_is_status_layer_open() === 1;
  }

  getActivePage(): number {
    return this.ex.mp_sysui_get_active_page();
  }

  /** Returns true if SysUI or SystemGestureRouter consumed the touch (false = forward to Guest app). */
  injectTouch(phase: number, id: number, x: number, y: number): boolean {
    return this.ex.mp_sysui_inject_touch(phase, id, Math.round(x), Math.round(y)) === 1;
  }

  supportsForwardedTouchQueue(): boolean {
    return typeof this.ex.mp_sysui_poll_forwarded_touch === "function";
  }

  /**
   * Drains every TouchSample forwarded by firmware SystemGestureRouter during the last injectTouch(),
   * including replayed initial DOWN / latest MOVE events when an edge-swipe candidate is rejected.
   */
  drainForwardedTouches(): SysUiForwardedTouch[] {
    const poll = this.ex.mp_sysui_poll_forwarded_touch;
    if (typeof poll !== "function") return [];
    const out: SysUiForwardedTouch[] = [];
    while (poll(this.touchQuadPtr) === 1) {
      const dv = this.memDv();
      out.push({
        phase: dv.getUint32(this.touchQuadPtr, true),
        id: dv.getUint32(this.touchQuadPtr + 4, true),
        x: dv.getInt32(this.touchQuadPtr + 8, true),
        y: dv.getInt32(this.touchQuadPtr + 12, true),
      });
    }
    return out;
  }

  tick(nowMs: number): boolean {
    return this.ex.mp_sysui_tick(Math.floor(nowMs) >>> 0) === 1;
  }

  takeDirtyRect(): SysUiDirtyRect | null {
    if (this.ex.mp_sysui_take_dirty_rect(this.dirtyRectPtr) !== 1) return null;
    const dv = this.memDv();
    return {
      x: dv.getUint32(this.dirtyRectPtr, true),
      y: dv.getUint32(this.dirtyRectPtr + 4, true),
      width: dv.getUint32(this.dirtyRectPtr + 8, true),
      height: dv.getUint32(this.dirtyRectPtr + 12, true),
    };
  }

  copyDirtyRgba(x: number, y: number, width: number, height: number): Uint8Array | null {
    const ptr = this.ex.mp_sysui_copy_dirty_rgba(x, y, width, height);
    if (ptr === 0) return null;
    const len = width * height * 4;
    return this.memU8().slice(ptr, ptr + len);
  }

  copyFullRgba(): Uint8Array | null {
    const ptr = this.ex.mp_sysui_copy_full_rgba();
    if (ptr === 0) return null;
    return this.memU8().slice(ptr, ptr + SYSUI_WIDTH * SYSUI_HEIGHT * 4);
  }

  drainHostEvents(): SysUiHostEvent[] {
    const events: SysUiHostEvent[] = [];
    while (this.ex.mp_sysui_poll_host_event(this.eventTriadPtr) !== SysUiHostEventType.NONE) {
      const dv = this.memDv();
      events.push({
        type: dv.getUint32(this.eventTriadPtr, true),
        arg0: dv.getUint32(this.eventTriadPtr + 4, true),
        arg1: dv.getUint32(this.eventTriadPtr + 8, true),
      });
    }
    return events;
  }
}
