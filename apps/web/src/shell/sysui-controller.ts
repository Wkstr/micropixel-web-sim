// SPDX-License-Identifier: Apache-2.0
// Dual-mode LVGL 9.6 System UI controller for Seeed reTerminal D1001 (portrait_800x1280).
// Drives micropixel-sysui.wasm on the main thread while the Guest app runs isolated in its Web Worker.

import {
  SYSUI_HEIGHT,
  SYSUI_LOCALES,
  SYSUI_WIDTH,
  SysUiActivePage,
  SysUiHostEventType,
  SysUiWasmBridge,
  findPackageCoverAsset,
  type LoadedAppPackage,
  type SysUiAppEntry,
  type SysUiForwardedTouch,
} from "@micropixel/sim-core";
import type { CanvasPresenter } from "./canvas-presenter.js";

export interface SysUiCatalogApp extends SysUiAppEntry {
  packageUrl?: string;
  coverUrl?: string;
  coverBytes?: Uint8Array;
  coverMime?: string;
  icon: string;
  tag: string;
  accent: string;
}

export interface SysUiCallbacks {
  onLaunchApp(appIndex: number): void;
  onStopApp(appIndex: number): void;
  onSuspendToHall(): void;
  onSetBrightness(percent: number): void;
  onSetVolume(percent: number): void;
  onSetLocale(locale: string): void;
  onLanguageSelect?(locale: string): void;
  onLanguageConfirm?(locale: string): void;
  onLanguageCancel?(): void;
  onSetTheme?(themeMode: number): void;
  onSetPerfOverlay?(enabled: boolean): void;
  onSetWifi?(enabled: boolean): void;
  onSetAutoSleep?(enabled: boolean, timeoutMinutes: number): void;
  onUninstallApp?(appIndex: number): void;
  onFormatExternalStorage?(): void;
  onOpenStatusLayer(overForeground: boolean): void;
  onCloseStatusLayer(returnToForeground: boolean): void;
  onPowerOff(): void;
}

const COVER_SIZE = 200;

// Matches upstream host_ui_theme.hpp card surface colors for PureBlack (0), DeepBlue (1), SoftIvory (2).
const THEME_CARD_SURFACE = ["#111214", "#111f32", "#ffffff"] as const;

async function decodeImageBlob(blob: Blob): Promise<ImageBitmap | HTMLImageElement | null> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fall through to HTMLImageElement
    }
  }
  return await new Promise<HTMLImageElement | null>((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

/** Center-crops and scales a real PNG/JPEG app cover onto a 200×200 theme-matched surface. */
function renderDecodedCoverRgba(source: ImageBitmap | HTMLImageElement, themeMode: number): Uint8Array {
  const canvas = document.createElement("canvas");
  canvas.width = COVER_SIZE;
  canvas.height = COVER_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return new Uint8Array(COVER_SIZE * COVER_SIZE * 4);

  ctx.fillStyle = THEME_CARD_SURFACE[themeMode] ?? THEME_CARD_SURFACE[0];
  ctx.fillRect(0, 0, COVER_SIZE, COVER_SIZE);

  const srcW = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  const srcH = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  if (srcW > 0 && srcH > 0) {
    const side = Math.min(srcW, srcH);
    const sx = (srcW - side) / 2;
    const sy = (srcH - side) / 2;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, sx, sy, side, side, 0, 0, COVER_SIZE, COVER_SIZE);
  }
  return new Uint8Array(ctx.getImageData(0, 0, COVER_SIZE, COVER_SIZE).data);
}

/** Renders a crisp 200×200 cover badge for a built-in app card in the D1001 LVGL App Hall. */
function renderDefaultCoverRgba(app: SysUiCatalogApp): Uint8Array {
  const canvas = document.createElement("canvas");
  canvas.width = COVER_SIZE;
  canvas.height = COVER_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return new Uint8Array(COVER_SIZE * COVER_SIZE * 4);

  // Subtle dark surface gradient tinted with the app's accent color
  const grad = ctx.createLinearGradient(0, 0, COVER_SIZE, COVER_SIZE);
  grad.addColorStop(0, "#171c26");
  grad.addColorStop(1, "#0d1117");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, COVER_SIZE, COVER_SIZE);

  // Soft radial accent glow
  const glow = ctx.createRadialGradient(COVER_SIZE * 0.5, COVER_SIZE * 0.44, 10, COVER_SIZE * 0.5, COVER_SIZE * 0.44, 92);
  glow.addColorStop(0, `${app.accent}55`);
  glow.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, COVER_SIZE, COVER_SIZE);

  // Centered rounded badge tile
  const tile = 92;
  const tx = (COVER_SIZE - tile) / 2;
  const ty = 38;
  ctx.fillStyle = app.accent;
  ctx.beginPath();
  ctx.roundRect(tx, ty, tile, tile, 24);
  ctx.fill();

  // Crisp emblem
  ctx.fillStyle = "#0b0f17";
  ctx.font = "700 44px system-ui, -apple-system, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(app.icon, COVER_SIZE / 2, ty + tile / 2 + 2);

  // Tag pill at bottom
  ctx.fillStyle = "rgba(255, 255, 255, 0.12)";
  ctx.beginPath();
  ctx.roundRect(COVER_SIZE / 2 - 38, 148, 76, 26, 13);
  ctx.fill();

  ctx.fillStyle = "#e2e8f0";
  ctx.font = "600 13px system-ui, -apple-system, sans-serif";
  ctx.fillText(app.tag.toUpperCase(), COVER_SIZE / 2, 161);

  return new Uint8Array(ctx.getImageData(0, 0, COVER_SIZE, COVER_SIZE).data);
}

export class SysUiController {
  private bridge: SysUiWasmBridge | null = null;
  private wasmBytes: Uint8Array | null = null;
  private readonly presenter: CanvasPresenter;
  private readonly callbacks: SysUiCallbacks;
  private apps: SysUiCatalogApp[] = [];
  private defaultCovers = new Map<number, Uint8Array>();
  private decodedCovers = new Map<number, ImageBitmap | HTMLImageElement>();
  private snapshotAppIndex = -1;
  private coverLoadGen = 0;
  private themeMode = 0;
  private nextCoverCacheKey = 100;
  private rafId = 0;
  private clockTimer = 0;
  private active = false;
  private wasForegroundVisual = false;
  private stepping = false;

  // Mirrored status bar state
  private batteryPercent = 85;
  private charging = true;
  private brightnessPercent = 85;
  private volumePercent = 80;
  private wifiConnected = true;

  constructor(presenter: CanvasPresenter, callbacks: SysUiCallbacks) {
    this.presenter = presenter;
    this.callbacks = callbacks;
  }

  isReady(): boolean {
    return this.bridge !== null;
  }

  isActive(): boolean {
    return this.active && this.bridge !== null;
  }

  isShowingUi(): boolean {
    if (!this.active || !this.bridge) return false;
    return this.bridge.getActivePage() !== SysUiActivePage.FOREGROUND || this.bridge.isStatusLayerOpen();
  }

  isStatusLayerOpen(): boolean {
    return Boolean(this.active && this.bridge && this.bridge.isStatusLayerOpen());
  }

  getActivePage(): number {
    return this.bridge ? this.bridge.getActivePage() : SysUiActivePage.HALL;
  }

  async load(url = "./artifacts/micropixel-sysui.wasm"): Promise<boolean> {
    if (this.bridge) return true;
    try {
      if (!this.wasmBytes) {
        const resp = await fetch(url, { cache: "no-store" });
        if (!resp.ok) return false;
        this.wasmBytes = new Uint8Array(await resp.arrayBuffer());
      }
      this.bridge = SysUiWasmBridge.instantiate(this.wasmBytes);
      this.syncClockAndStatus();
      return true;
    } catch {
      return false;
    }
  }

  private clearDecodedCovers(): void {
    for (const src of this.decodedCovers.values()) {
      if (typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap) {
        src.close();
      }
    }
    this.decodedCovers.clear();
  }

  private applyDecodedCover(appIndex: number, source: ImageBitmap | HTMLImageElement): void {
    if (!this.bridge || appIndex < 0 || appIndex >= this.apps.length) return;
    const prev = this.decodedCovers.get(appIndex);
    if (prev && prev !== source && typeof ImageBitmap !== "undefined" && prev instanceof ImageBitmap) {
      prev.close();
    }
    this.decodedCovers.set(appIndex, source);
    const rgba = renderDecodedCoverRgba(source, this.themeMode);
    this.defaultCovers.set(appIndex, rgba);
    if (appIndex !== this.snapshotAppIndex) {
      this.bridge.setAppCoverFromRgba(appIndex, rgba, COVER_SIZE, COVER_SIZE, this.nextCoverCacheKey++);
      if (this.active && this.isShowingUi()) {
        this.stepAndPresent(false);
      }
    }
  }

  private recompositeCoversForTheme(): void {
    if (!this.bridge || this.decodedCovers.size === 0) return;
    for (const [appIndex, source] of this.decodedCovers.entries()) {
      const rgba = renderDecodedCoverRgba(source, this.themeMode);
      this.defaultCovers.set(appIndex, rgba);
      if (appIndex !== this.snapshotAppIndex) {
        this.bridge.setAppCoverFromRgba(appIndex, rgba, COVER_SIZE, COVER_SIZE, this.nextCoverCacheKey++);
      }
    }
  }

  private async loadRealCovers(apps: SysUiCatalogApp[], gen: number): Promise<void> {
    await Promise.allSettled(
      apps.map(async (app, idx) => {
        let blob: Blob | null = null;
        if (app.coverBytes && app.coverBytes.byteLength > 0) {
          blob = new Blob([app.coverBytes as BlobPart], { type: app.coverMime || "image/png" });
        } else if (app.coverUrl) {
          const resp = await fetch(app.coverUrl);
          if (!resp.ok || gen !== this.coverLoadGen || !this.bridge) return;
          blob = await resp.blob();
        }
        if (!blob) return;
        const decoded = await decodeImageBlob(blob);
        if (!decoded) return;
        if (gen !== this.coverLoadGen || !this.bridge) {
          if (typeof ImageBitmap !== "undefined" && decoded instanceof ImageBitmap) {
            decoded.close();
          }
          return;
        }
        this.applyDecodedCover(idx, decoded);
      }),
    );
  }

  async applyCoverFromPackage(appIndex: number, pkg: LoadedAppPackage): Promise<boolean> {
    if (!this.bridge || appIndex < 0 || appIndex >= this.apps.length) return false;
    if (this.decodedCovers.has(appIndex)) return true;
    const asset = findPackageCoverAsset(pkg);
    if (!asset) return false;
    const mime = asset.format === "jpeg" ? "image/jpeg" : "image/png";
    const blob = new Blob([asset.bytes as BlobPart], { type: mime });
    const gen = this.coverLoadGen;
    const decoded = await decodeImageBlob(blob);
    if (!decoded) return false;
    if (gen !== this.coverLoadGen || !this.bridge) {
      if (typeof ImageBitmap !== "undefined" && decoded instanceof ImageBitmap) {
        decoded.close();
      }
      return false;
    }
    this.applyDecodedCover(appIndex, decoded);
    return true;
  }

  setApps(apps: SysUiCatalogApp[]): void {
    this.apps = apps;
    this.defaultCovers.clear();
    this.clearDecodedCovers();
    this.snapshotAppIndex = -1;
    const gen = ++this.coverLoadGen;
    if (!this.bridge) return;
    this.bridge.setApps(apps);
    for (let i = 0; i < apps.length; i++) {
      const rgba = renderDefaultCoverRgba(apps[i]);
      this.defaultCovers.set(i, rgba);
      this.bridge.setAppCoverFromRgba(i, rgba, COVER_SIZE, COVER_SIZE, this.nextCoverCacheKey++);
    }
    this.syncClockAndStatus();
    if (this.active && this.isShowingUi()) {
      if (this.stepping) {
        this.bridge.tick(performance.now());
      } else {
        this.stepAndPresent(true);
      }
    }
    void this.loadRealCovers(apps, gen);
  }

  restoreDefaultCover(appIndex: number): void {
    if (this.snapshotAppIndex === appIndex) {
      this.snapshotAppIndex = -1;
    }
    if (!this.bridge) return;
    const rgba = this.defaultCovers.get(appIndex);
    if (rgba) {
      this.bridge.setAppCoverFromRgba(appIndex, rgba, COVER_SIZE, COVER_SIZE, this.nextCoverCacheKey++);
    }
  }

  setAppSnapshotCover(appIndex: number, rgba: Uint8Array, size = COVER_SIZE): void {
    if (!this.bridge || appIndex < 0 || appIndex >= this.apps.length) return;
    this.snapshotAppIndex = appIndex;
    this.bridge.setAppCoverFromRgba(appIndex, rgba, size, size, this.nextCoverCacheKey++);
  }

  setRunningApp(appIndex: number): void {
    this.bridge?.setRunningApp(appIndex);
  }

  setStatusState(partial: {
    batteryPercent?: number;
    charging?: boolean;
    brightnessPercent?: number;
    volumePercent?: number;
    wifiConnected?: boolean;
  }): void {
    if (partial.batteryPercent !== undefined) this.batteryPercent = partial.batteryPercent;
    if (partial.charging !== undefined) this.charging = partial.charging;
    if (partial.brightnessPercent !== undefined) this.brightnessPercent = partial.brightnessPercent;
    if (partial.volumePercent !== undefined) this.volumePercent = partial.volumePercent;
    if (partial.wifiConnected !== undefined) this.wifiConnected = partial.wifiConnected;
    this.syncClockAndStatus();
  }

  setLocale(localeTag: string): void {
    if (!this.bridge) return;
    this.bridge.setLocale(localeTag);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
  }

  setTheme(mode: number): void {
    this.themeMode = Math.max(0, Math.min(2, Math.round(mode)));
    if (!this.bridge) return;
    this.bridge.setTheme(this.themeMode);
    this.recompositeCoversForTheme();
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
  }

  installLanguageTtf(ttfBytes: Uint8Array | null): boolean {
    if (!this.bridge) return false;
    const ok = this.bridge.installLanguageTtf(ttfBytes);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
    return ok;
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
    if (!this.bridge) return;
    this.bridge.setLanguagePackState(opts);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
  }

  applyLanguagePack(localeTag: string, ttfBytes: Uint8Array | null): boolean {
    if (!this.bridge) return false;
    const ok = this.bridge.applyLanguagePack(localeTag, ttfBytes);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
    return ok;
  }

  getLanguageState(): { locale: string; state: number; languageView: boolean; languageSheet: boolean } | null {
    return this.bridge ? this.bridge.getLanguageState() : null;
  }

  setPerfMetrics(fps: number, frameUs: number, linearMemKib: number, frameCount: number): void {
    if (!this.bridge) return;
    this.bridge.setPerfMetrics({ fps, frameUs, linearMemKib, frameCount });
    if (this.active && this.bridge.isStatusLayerOpen()) {
      this.stepAndPresent(false);
    }
  }

  setPerfOverlay(enabled: boolean): void {
    if (!this.bridge) return;
    this.bridge.setPerfOverlay(enabled);
    if (this.active && this.bridge.isStatusLayerOpen()) {
      this.stepAndPresent(false);
    }
  }

  isPerfOverlayEnabled(): boolean {
    return this.bridge ? this.bridge.isPerfOverlayEnabled() : false;
  }

  setWifiEnabled(enabled: boolean, connected = enabled): void {
    this.wifiConnected = enabled && connected;
    if (!this.bridge) return;
    this.bridge.setWifiEnabled(enabled, connected);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(false);
    }
  }

  setAutoSleep(enabled: boolean, timeoutMinutes: number): void {
    if (!this.bridge) return;
    this.bridge.setAutoSleep(enabled, timeoutMinutes);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(false);
    }
  }

  activate(startInHall: boolean): void {
    if (!this.bridge) return;
    this.active = true;
    this.syncClockAndStatus();
    if (startInHall) {
      this.bridge.enterHall();
      this.wasForegroundVisual = false;
      this.stepAndPresent(true);
    } else {
      if (this.bridge.isStatusLayerOpen()) {
        this.bridge.closeStatusLayer();
      }
      this.bridge.enterForeground();
      this.wasForegroundVisual = true;
    }
    this.startLoop();
  }

  deactivate(): void {
    this.active = false;
    this.coverLoadGen++;
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    clearInterval(this.clockTimer);
    this.clockTimer = 0;
  }

  enterHall(): void {
    if (!this.bridge) return;
    this.bridge.enterHall();
    this.wasForegroundVisual = false;
    if (this.active) {
      if (this.stepping) {
        this.bridge.tick(performance.now());
      } else {
        this.stepAndPresent(true);
      }
    }
  }

  enterForeground(): void {
    if (!this.bridge) return;
    if (this.bridge.isStatusLayerOpen()) {
      this.bridge.closeStatusLayer();
    }
    this.bridge.enterForeground();
    this.wasForegroundVisual = true;
  }

  toggleStatusLayer(): void {
    if (!this.active || !this.bridge) return;
    if (this.bridge.isStatusLayerOpen()) {
      this.bridge.closeStatusLayer();
    } else {
      this.bridge.openStatusLayer();
    }
    this.stepAndPresent(false);
  }

  back(): void {
    if (!this.active || !this.bridge) return;
    this.bridge.back();
    this.stepAndPresent(false);
  }

  /**
   * Feeds a pointer event into SysUI / SystemGestureRouter and returns the exact sequence of
   * TouchSamples that should be forwarded to the foreground Guest app (matching hardware
   * SystemGestureRouter replay semantics 1:1 when an edge-swipe candidate is rejected).
   */
  routeTouch(phase: number, id: number, x: number, y: number): SysUiForwardedTouch[] {
    if (!this.active || !this.bridge) {
      return [{ phase, id, x, y }];
    }
    // Sync monotonic clock BEFORE injecting touch so SystemGestureRouter's 600 ms edge-swipe
    // timeout and 300 ms post-gesture guard never see a stale timestamp after foreground play.
    this.bridge.tick(performance.now());
    const consumed = this.bridge.injectTouch(phase, id, x, y);
    const forwarded = this.bridge.drainForwardedTouches();
    this.stepAndPresent(false);
    if (forwarded.length > 0) {
      return forwarded;
    }
    // Backward-compat fallback if loaded WASM predates mp_sysui_poll_forwarded_touch
    if (!consumed && !this.bridge.supportsForwardedTouchQueue()) {
      return [{ phase, id, x, y }];
    }
    return [];
  }

  /**
   * Feeds a pointer event into SysUI / SystemGestureRouter.
   * Returns true if SysUI consumed it (do not forward to Guest Worker).
   */
  handleTouch(phase: number, id: number, x: number, y: number): boolean {
    return this.routeTouch(phase, id, x, y).length === 0;
  }

  private syncClockAndStatus(): void {
    if (!this.bridge) return;
    const now = new Date();
    this.bridge.setStatus({
      batteryPercent: this.batteryPercent,
      charging: this.charging,
      brightnessPercent: this.brightnessPercent,
      volumePercent: this.volumePercent,
      hour: now.getHours(),
      minute: now.getMinutes(),
      wifiConnected: this.wifiConnected,
    });
  }

  private startLoop(): void {
    cancelAnimationFrame(this.rafId);
    clearInterval(this.clockTimer);
    this.clockTimer = window.setInterval(() => {
      if (this.active) this.syncClockAndStatus();
    }, 5000);

    const frame = () => {
      if (!this.active) return;
      if (this.isShowingUi()) {
        this.stepAndPresent(false);
      }
      this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
  }

  private stepAndPresent(forceFull: boolean): void {
    if (!this.bridge || !this.active || this.stepping) return;
    this.stepping = true;
    try {
      const prevForegroundVisual = this.wasForegroundVisual;
      this.bridge.tick(performance.now());

      // Process host events BEFORE presenting pixels so onOpenStatusLayer / onSuspendToHall can snapshot the live Guest canvas!
      const events = this.bridge.drainHostEvents();
      for (const ev of events) {
        switch (ev.type) {
          case SysUiHostEventType.OPEN_STATUS_LAYER:
            this.callbacks.onOpenStatusLayer(prevForegroundVisual);
            break;
          case SysUiHostEventType.CLOSE_STATUS_LAYER:
            this.callbacks.onCloseStatusLayer(this.bridge.getActivePage() === SysUiActivePage.FOREGROUND);
            break;
          case SysUiHostEventType.LAUNCH_APP:
            this.callbacks.onLaunchApp(ev.arg0);
            break;
          case SysUiHostEventType.STOP_APP:
            this.callbacks.onStopApp(ev.arg0);
            break;
          case SysUiHostEventType.SUSPEND_TO_HALL:
            this.callbacks.onSuspendToHall();
            break;
          case SysUiHostEventType.SET_BRIGHTNESS:
            this.brightnessPercent = ev.arg0;
            this.callbacks.onSetBrightness(ev.arg0);
            break;
          case SysUiHostEventType.SET_VOLUME:
            this.volumePercent = ev.arg0;
            this.callbacks.onSetVolume(ev.arg0);
            break;
          case SysUiHostEventType.SET_THEME:
            this.themeMode = ev.arg0;
            this.recompositeCoversForTheme();
            this.callbacks.onSetTheme?.(ev.arg0);
            break;
          case SysUiHostEventType.SET_LOCALE: {
            const tag = SYSUI_LOCALES[ev.arg0] ?? "en";
            this.callbacks.onSetLocale(tag);
            break;
          }
          case SysUiHostEventType.LANGUAGE_SELECT: {
            const tag = SYSUI_LOCALES[ev.arg0] ?? "en";
            this.callbacks.onLanguageSelect?.(tag);
            break;
          }
          case SysUiHostEventType.LANGUAGE_CONFIRM: {
            const tag = SYSUI_LOCALES[ev.arg0] ?? "en";
            this.callbacks.onLanguageConfirm?.(tag);
            break;
          }
          case SysUiHostEventType.LANGUAGE_CANCEL:
            this.callbacks.onLanguageCancel?.();
            break;
          case SysUiHostEventType.PERF_OVERLAY:
            this.callbacks.onSetPerfOverlay?.(ev.arg0 !== 0);
            break;
          case SysUiHostEventType.SET_WIFI:
            this.wifiConnected = ev.arg0 !== 0;
            this.callbacks.onSetWifi?.(ev.arg0 !== 0);
            break;
          case SysUiHostEventType.SET_AUTO_SLEEP:
            this.callbacks.onSetAutoSleep?.(ev.arg0 !== 0, ev.arg1);
            break;
          case SysUiHostEventType.UNINSTALL_APP:
            this.callbacks.onUninstallApp?.(ev.arg0);
            break;
          case SysUiHostEventType.FORMAT_EXTERNAL_STORAGE:
            this.callbacks.onFormatExternalStorage?.();
            break;
          case SysUiHostEventType.POWER_OFF:
            this.callbacks.onPowerOff();
            break;
        }
      }

      const showingUi = this.isShowingUi();
      this.wasForegroundVisual = !showingUi;
      if (!showingUi) {
        // Discard any trailing SysUI dirty rect once switched to foreground Guest
        this.bridge.takeDirtyRect();
        return;
      }

      if (forceFull || prevForegroundVisual) {
        this.bridge.takeDirtyRect();
        const full = this.bridge.copyFullRgba();
        if (full) {
          this.presenter.presentDirty(0, 0, SYSUI_WIDTH, SYSUI_HEIGHT, full);
        }
        return;
      }

      const dirty = this.bridge.takeDirtyRect();
      if (dirty) {
        const rgba = this.bridge.copyDirtyRgba(dirty.x, dirty.y, dirty.width, dirty.height);
        if (rgba) {
          this.presenter.presentDirty(dirty.x, dirty.y, dirty.width, dirty.height, rgba);
        }
      }
    } finally {
      this.stepping = false;
    }
  }
}
