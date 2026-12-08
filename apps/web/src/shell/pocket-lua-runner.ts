// SPDX-License-Identifier: Apache-2.0
// Browser runner for zero-compile Seeed XIAO Pocket Lua (.ccapp / .lua) apps
// inside micropixel-web-sim (supports both 480x480 xiao-pocket and 800x1280 D1001).

import {
  PocketLuaHost,
  TouchPhase,
  isCcappArchive,
  isCclpPayload,
  packPocketLuaToCcapp,
  parseCcappArchive,
  type LoadedPocketLuaApp,
  type PocketImuSample,
} from "@micropixel/sim-core";

export interface PocketLuaRunnerCallbacks {
  onFrame: (rgba: Uint8Array, width: number, height: number) => void;
  onLog: (level: number, message: string) => void;
  onError: (stage: string, message: string) => void;
  onStatus: (running: boolean, label: string) => void;
  getImu: () => PocketImuSample;
  getBattery: () => { percent: number; charging: boolean; mv: number };
}

export class PocketLuaRunner {
  private wasmModule: WebAssembly.Module | null = null;
  private baseSdkModules: Record<string, string> | null = null;
  private host: PocketLuaHost | null = null;
  private rafId = 0;
  private lastTickMs = 0;
  private activeCcappBytes: Uint8Array | null = null;
  private activeApp: LoadedPocketLuaApp | null = null;

  constructor(private readonly callbacks: PocketLuaRunnerCallbacks) {}

  get isRunning(): boolean {
    return Boolean(this.host?.isRunning);
  }

  get currentApp(): LoadedPocketLuaApp | null {
    return this.activeApp;
  }

  get currentCcappBytes(): Uint8Array | null {
    return this.activeCcappBytes;
  }

  private async ensureRuntimeLoaded(): Promise<WebAssembly.Module> {
    if (this.wasmModule) return this.wasmModule;
    const resp = await fetch("./artifacts/pocket-lua.wasm", { cache: "no-store" });
    if (!resp.ok) {
      throw new Error(`Failed to load pocket-lua.wasm (HTTP ${resp.status})`);
    }
    const bytes = new Uint8Array(await resp.arrayBuffer());
    this.wasmModule = await WebAssembly.compile(bytes as BufferSource);
    return this.wasmModule;
  }

  private async ensureBaseSdkLoaded(): Promise<Record<string, string>> {
    if (this.baseSdkModules) return this.baseSdkModules;
    const resp = await fetch("./artifacts/pocket-codecraft-sdk.json", { cache: "no-store" });
    if (!resp.ok) {
      throw new Error(`Failed to load pocket-codecraft-sdk.json (HTTP ${resp.status})`);
    }
    this.baseSdkModules = (await resp.json()) as Record<string, string>;
    return this.baseSdkModules;
  }

  async launchBytes(
    bytes: Uint8Array,
    fileName: string,
    boardId: string,
    physicalWidth: number,
    physicalHeight: number,
  ): Promise<{ app: LoadedPocketLuaApp; ccappBytes: Uint8Array }> {
    this.stop();
    const mod = await this.ensureRuntimeLoaded();

    let ccappBytes: Uint8Array;
    let app: LoadedPocketLuaApp;

    if (isCcappArchive(bytes)) {
      ccappBytes = bytes;
      app = parseCcappArchive(bytes, fileName);
    } else if (fileName.toLowerCase().endsWith(".lua")) {
      const baseSdk = await this.ensureBaseSdkLoaded();
      const stem = fileName.replace(/\.lua$/i, "") || "lua_app";
      const luaSource = new TextDecoder().decode(bytes);
      const packed = packPocketLuaToCcapp({
        manifest: {
          id: `local.pocket.${stem.replace(/[^a-zA-Z0-9._-]/g, "_").toLowerCase()}`,
          name: stem,
          version: "0.1.0",
          surface: boardId === "reterminal-d1001" ? "portrait" : "square",
          targets: ["pocket", "d1001"],
        },
        appLuaFiles: { "lua/main.lua": luaSource },
        baseSdkModules: baseSdk,
      });
      ccappBytes = packed.ccappBytes;
      app = parseCcappArchive(ccappBytes, `${stem}.ccapp`);
    } else if (isCclpPayload(bytes)) {
      const stem = fileName.replace(/\.(luap|bundle|cclp)$/i, "") || "lua_app";
      app = {
        appId: `local.pocket.${stem}`,
        title: stem,
        version: "0.1.0",
        surface: "square",
        targets: ["pocket"],
        manifest: {
          formatVersion: 4,
          abi: 1,
          id: `local.pocket.${stem}`,
          name: stem,
          version: "0.1.0",
          entry: "app.lua.bundle",
        },
        cclpBytes: bytes,
        entries: new Map(),
        assets: new Map(),
        sourceLabel: fileName,
      };
      ccappBytes = bytes;
    } else {
      throw new Error(`Unsupported Pocket Lua file: ${fileName}`);
    }

    const host = new PocketLuaHost(mod, {
      boardId,
      physicalWidth,
      physicalHeight,
      viewportMode: "auto",
      callbacks: {
        onFrame: (rgba, w, h) => this.callbacks.onFrame(rgba, w, h),
        onLog: (lvl, msg) => this.callbacks.onLog(lvl, msg),
        onError: (stage, msg) => {
          this.callbacks.onError(stage, msg);
          this.callbacks.onStatus(false, `lua err: ${stage}`);
        },
        getImu: () => this.callbacks.getImu(),
        getBattery: () => this.callbacks.getBattery(),
      },
    });

    this.host = host;
    this.activeApp = app;
    this.activeCcappBytes = ccappBytes;
    host.loadApp(app);
    this.callbacks.onStatus(true, `lua · ${host.viewport.logicalWidth}x${host.viewport.logicalHeight}`);

    this.lastTickMs = performance.now();
    const tick = (now: number) => {
      if (!this.host || !this.host.isRunning) {
        this.rafId = 0;
        return;
      }
      const dt = Math.min(100, Math.max(0, now - this.lastTickMs));
      this.lastTickMs = now;
      if (dt > 0) {
        this.host.step(dt);
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
    return { app, ccappBytes };
  }

  injectTouch(phase: number, x: number, y: number): void {
    if (!this.host || !this.host.isRunning) return;
    if (phase === TouchPhase.MICROPIXEL_TOUCH_DOWN) {
      this.host.sendPointerDown(x, y);
    } else if (phase === TouchPhase.MICROPIXEL_TOUCH_MOVE) {
      this.host.sendPointerMove(x, y);
    } else if (phase === TouchPhase.MICROPIXEL_TOUCH_UP || phase === TouchPhase.MICROPIXEL_TOUCH_CANCEL) {
      this.host.sendPointerUp(x, y);
    }
  }

  injectArrowKey(key: string): boolean {
    if (!this.host || !this.host.isRunning) return false;
    if (key === "ArrowLeft") {
      this.host.sendSwipe("left");
      return true;
    }
    if (key === "ArrowRight") {
      this.host.sendSwipe("right");
      return true;
    }
    if (key === "ArrowUp") {
      this.host.sendSwipe("up");
      return true;
    }
    if (key === "ArrowDown") {
      this.host.sendSwipe("down");
      return true;
    }
    return false;
  }

  stop(): void {
    if (this.rafId) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.host) {
      this.host.unload();
      this.host = null;
    }
    this.activeApp = null;
    this.activeCcappBytes = null;
  }
}
