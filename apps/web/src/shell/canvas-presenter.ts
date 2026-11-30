// SPDX-License-Identifier: Apache-2.0
// Canvas 2D dirty-rect presenter with backlight gamma dimming, dirty-rect heatmap overlay,
// safe_inset ruler overlay, one-click PNG screenshot + SHA-256, and 60 FPS offscreen MediaRecorder.

export interface DirtyRectOverlay {
  x: number;
  y: number;
  width: number;
  height: number;
  ts: number;
}

export interface PerfHudOverlayState {
  visible: boolean;
  fps: number;
  frameUs: number;
  cpuTotal: number;
  cpuCore0: number;
  cpuCore1: number;
  themeMode: number;
}

export class CanvasPresenter {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly overlayCanvas: HTMLCanvasElement;
  private readonly overlayCtx: CanvasRenderingContext2D;
  private readonly dimLayer: HTMLElement;
  private width = 800;
  private height = 1280;
  private dirtyHistory: DirtyRectOverlay[] = [];
  public showDirtyHeatmap = false;
  public showSafeInset = false;
  private safeInset = { top: 0, right: 0, bottom: 0, left: 0 };
  private perfHud: PerfHudOverlayState = {
    visible: false,
    fps: 0,
    frameUs: 0,
    cpuTotal: 0,
    cpuCore0: 0,
    cpuCore1: 0,
    themeMode: 0,
  };

  // 60 FPS pure-screen MediaRecorder state
  private recorder: MediaRecorder | null = null;
  private recordChunks: Blob[] = [];
  private recordOffscreen: HTMLCanvasElement | null = null;
  private recordOffscreenCtx: CanvasRenderingContext2D | null = null;
  private recordRaf = 0;

  constructor(canvas: HTMLCanvasElement, overlayCanvas: HTMLCanvasElement, dimLayer: HTMLElement) {
    this.canvas = canvas;
    this.overlayCanvas = overlayCanvas;
    this.dimLayer = dimLayer;
    const ctx = canvas.getContext("2d", { alpha: false });
    const octx = overlayCanvas.getContext("2d");
    if (!ctx || !octx) throw new Error("Canvas 2D context unavailable");
    this.ctx = ctx;
    this.overlayCtx = octx;
  }

  configure(width: number, height: number, safeInset: { top: number; right: number; bottom: number; left: number }): void {
    this.width = width;
    this.height = height;
    this.safeInset = safeInset;
    this.canvas.width = width;
    this.canvas.height = height;
    this.overlayCanvas.width = width;
    this.overlayCanvas.height = height;
    this.ctx.fillStyle = "#000000";
    this.ctx.fillRect(0, 0, width, height);
    this.dirtyHistory = [];
    this.redrawOverlay();
  }

  setBrightness(percent: number, screenOn = true): void {
    if (!screenOn || percent <= 0) {
      this.dimLayer.style.opacity = "1";
      return;
    }
    const norm = Math.max(0, Math.min(100, percent)) / 100;
    // Matches kode-sim gamma dimming curve
    const opacity = Math.max(0, Math.min(1, 1 - Math.pow(norm, 0.6)));
    this.dimLayer.style.opacity = opacity.toFixed(3);
  }

  presentDirty(x: number, y: number, w: number, h: number, rgba: Uint8Array): void {
    if (w <= 0 || h <= 0) return;
    const clamped = new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength);
    const img = new ImageData(clamped, w, h);
    this.ctx.putImageData(img, x, y);
    if (this.showDirtyHeatmap) {
      this.dirtyHistory.push({ x, y, width: w, height: h, ts: performance.now() });
      if (this.dirtyHistory.length > 24) this.dirtyHistory.shift();
    }
    this.redrawOverlay();
  }

  captureFullImageData(): ImageData {
    return this.ctx.getImageData(0, 0, this.width, this.height);
  }

  putFullImageData(img: ImageData): void {
    if (img.width === this.width && img.height === this.height) {
      this.ctx.putImageData(img, 0, 0);
      this.redrawOverlay();
    }
  }

  /** Center-crops the current display canvas into a square RGBA thumbnail (for D1001 Hall running-app cover). */
  captureThumbnailRgba(targetSize: number): Uint8Array {
    const off = document.createElement("canvas");
    off.width = targetSize;
    off.height = targetSize;
    const ctx2d = off.getContext("2d");
    if (!ctx2d) return new Uint8Array(targetSize * targetSize * 4);
    const side = Math.min(this.width, this.height);
    const sx = Math.floor((this.width - side) / 2);
    const sy = Math.floor((this.height - side) / 2);
    ctx2d.imageSmoothingEnabled = true;
    ctx2d.imageSmoothingQuality = "high";
    ctx2d.drawImage(this.canvas, sx, sy, side, side, 0, 0, targetSize, targetSize);
    return new Uint8Array(ctx2d.getImageData(0, 0, targetSize, targetSize).data);
  }

  setPerfHud(partial: Partial<PerfHudOverlayState>): void {
    Object.assign(this.perfHud, partial);
    this.redrawOverlay();
  }

  redrawOverlay(): void {
    const ctx = this.overlayCtx;
    ctx.clearRect(0, 0, this.width, this.height);

    if (this.showSafeInset) {
      const { top, right, bottom, left } = this.safeInset;
      if (top || right || bottom || left) {
        ctx.save();
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = Math.max(2, Math.round(this.width / 250));
        ctx.setLineDash([8, 6]);
        ctx.strokeRect(left + 1, top + 1, this.width - left - right - 2, this.height - top - bottom - 2);
        ctx.restore();
      }
    }

    if (this.showDirtyHeatmap) {
      const now = performance.now();
      this.dirtyHistory = this.dirtyHistory.filter((d) => now - d.ts < 800);
      for (const d of this.dirtyHistory) {
        const age = (now - d.ts) / 800;
        ctx.save();
        ctx.strokeStyle = `rgba(244, 63, 94, ${(1 - age) * 0.9})`;
        ctx.fillStyle = `rgba(244, 63, 94, ${(1 - age) * 0.18})`;
        ctx.lineWidth = 2;
        ctx.fillRect(d.x, d.y, d.width, d.height);
        ctx.strokeRect(d.x + 1, d.y + 1, Math.max(1, d.width - 2), Math.max(1, d.height - 2));
        ctx.restore();
      }
    }

    if (this.perfHud.visible) {
      const { fps, frameUs, cpuTotal, cpuCore0, cpuCore1, themeMode } = this.perfHud;
      const msText = (frameUs / 1000).toFixed(1);
      const label = `CPU ${cpuTotal}% [0:${cpuCore0} 1:${cpuCore1}]  FPS ${fps}  ${msText}ms`;
      const fontSize = Math.max(14, Math.round(this.width * 0.022));
      ctx.save();
      ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      const textW = ctx.measureText(label).width;
      const padX = Math.round(fontSize * 0.65);
      const padY = Math.round(fontSize * 0.35);
      const pillW = Math.ceil(textW + padX * 2);
      const pillH = Math.ceil(fontSize + padY * 2);
      const pillX = Math.round((this.width - pillW) / 2);
      const pillY = 7; // Matches D1001 status_layer_ui.cpp Scale480To800(4) = 7
      const isLight = themeMode === 2;
      ctx.fillStyle = isLight ? "rgba(255, 255, 255, 0.86)" : themeMode === 1 ? "rgba(17, 31, 50, 0.80)" : "rgba(17, 18, 20, 0.78)";
      ctx.strokeStyle = isLight ? "rgba(175, 168, 156, 0.75)" : "rgba(114, 210, 91, 0.45)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, pillH, Math.round(pillH / 2));
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = isLight ? "#1d2024" : "#f4f5f2";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, this.width / 2, pillY + pillH / 2 + 0.5);
      ctx.restore();
    }
  }

  async capturePngWithHash(): Promise<{ blob: Blob; sha256: string; width: number; height: number }> {
    const imgData = this.ctx.getImageData(0, 0, this.width, this.height);
    const digest = await crypto.subtle.digest("SHA-256", imgData.data);
    const sha256 = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const blob = await new Promise<Blob>((resolve, reject) => {
      this.canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png");
    });
    return { blob, sha256, width: this.width, height: this.height };
  }

  isRecording(): boolean {
    return this.recorder !== null && this.recorder.state === "recording";
  }

  startRecording(): string {
    if (this.isRecording()) return "";
    this.recordOffscreen = document.createElement("canvas");
    this.recordOffscreen.width = this.width;
    this.recordOffscreen.height = this.height;
    this.recordOffscreenCtx = this.recordOffscreen.getContext("2d");

    const stream = this.recordOffscreen.captureStream(60);
    const candidates = ["video/mp4;codecs=avc1.42001E", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
    this.recordChunks = [];
    this.recorder = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 2_500_000 } : undefined);
    this.recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) this.recordChunks.push(ev.data);
    };
    this.recorder.start(250);

    const pump = () => {
      if (!this.isRecording()) return;
      this.recordOffscreenCtx?.drawImage(this.canvas, 0, 0);
      this.recordRaf = requestAnimationFrame(pump);
    };
    this.recordRaf = requestAnimationFrame(pump);
    return mimeType || "video/webm";
  }

  async stopRecording(): Promise<{ blob: Blob; ext: string } | null> {
    if (!this.recorder) return null;
    cancelAnimationFrame(this.recordRaf);
    const rec = this.recorder;
    const mime = rec.mimeType || "video/webm";
    const blob = await new Promise<Blob>((resolve) => {
      rec.onstop = () => resolve(new Blob(this.recordChunks, { type: mime }));
      rec.stop();
    });
    this.recorder = null;
    this.recordOffscreen = null;
    this.recordOffscreenCtx = null;
    return { blob, ext: mime.includes("mp4") ? "mp4" : "webm" };
  }
}
