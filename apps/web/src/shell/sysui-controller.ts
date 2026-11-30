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
  type SysUiAppEntry,
} from "@micropixel/sim-core";
import type { CanvasPresenter } from "./canvas-presenter.js";

export interface SysUiCatalogApp extends SysUiAppEntry {
  packageUrl: string;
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
  onOpenStatusLayer(overForeground: boolean): void;
  onCloseStatusLayer(returnToForeground: boolean): void;
  onPowerOff(): void;
}

const COVER_SIZE = 200;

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
        const resp = await fetch(url);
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

  setApps(apps: SysUiCatalogApp[]): void {
    this.apps = apps;
    this.defaultCovers.clear();
    if (!this.bridge) return;
    this.bridge.setApps(apps);
    for (let i = 0; i < apps.length; i++) {
      const rgba = renderDefaultCoverRgba(apps[i]);
      this.defaultCovers.set(i, rgba);
      this.bridge.setAppCoverFromRgba(i, rgba, COVER_SIZE, COVER_SIZE, this.nextCoverCacheKey++);
    }
    this.syncClockAndStatus();
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
  }

  restoreDefaultCover(appIndex: number): void {
    if (!this.bridge) return;
    const rgba = this.defaultCovers.get(appIndex);
    if (rgba) {
      this.bridge.setAppCoverFromRgba(appIndex, rgba, COVER_SIZE, COVER_SIZE, this.nextCoverCacheKey++);
    }
  }

  setAppSnapshotCover(appIndex: number, rgba: Uint8Array, size = COVER_SIZE): void {
    if (!this.bridge || appIndex < 0 || appIndex >= this.apps.length) return;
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

  installLanguageTtf(ttfBytes: Uint8Array | null): boolean {
    if (!this.bridge) return false;
    const ok = this.bridge.installLanguageTtf(ttfBytes);
    if (this.active && this.isShowingUi()) {
      this.stepAndPresent(true);
    }
    return ok;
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
      this.bridge.enterForeground();
      this.wasForegroundVisual = true;
    }
    this.startLoop();
  }

  deactivate(): void {
    this.active = false;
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
   * Feeds a pointer event into SysUI / SystemGestureRouter.
   * Returns true if SysUI consumed it (do not forward to Guest Worker).
   */
  handleTouch(phase: number, id: number, x: number, y: number): boolean {
    if (!this.active || !this.bridge) return false;
    const consumed = this.bridge.injectTouch(phase, id, x, y);
    this.stepAndPresent(false);
    return consumed;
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
          case SysUiHostEventType.SET_LOCALE: {
            const tag = SYSUI_LOCALES[ev.arg0] ?? "en";
            this.callbacks.onSetLocale(tag);
            break;
          }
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
