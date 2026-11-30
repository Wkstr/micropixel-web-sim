// SPDX-License-Identifier: Apache-2.0
// Main-thread HostRouter:
// - Orchestrates Guest Web Worker (SAB + Atomics.wait primary, WebAssembly JSPI auto-fallback)
// - Enforces 3000ms Watchdog with worker.terminate() kill switch
// - Pre-decodes PNG/JPEG via createImageBitmap & Ogg Opus via WebAudio decodeAudioData
// - Enforces 75ms minimum press hold floor for mouse/key taps (prevents firmware debounce drops)
// - Polls browser Gamepad API, handles IndexedDB KV persistence, ?embed=1 heartbeat,
//   and optional local control WebSocket bridge for `tools/micropixel --transport sim`.
// - Cleanly structured around kHall <-> kForeground state to drop in Phase 2 SysUI WASM.

import {
  InputAxis,
  KeyCode,
  KeyPhase,
  SAB_HEARTBEAT_INDEX,
  SAB_STATE_INDEX,
  TouchPhase,
  WORKER_STATE_IDLE,
  WORKER_STATE_RUNNING,
  parseKeyCode,
  parseKeyPhase,
  parseTouchPhase,
  supportsWasmJspi,
  type AbiTraceEntry,
  type AppDiagnostic,
  type BoardProfile,
  type HostSnapshot,
  type LoadedAppPackage,
  type LogEntry,
} from "@micropixel/sim-core";
import { BrowserAudioOutput } from "../audio/browser-audio.js";
import { CanvasPresenter } from "./canvas-presenter.js";
import { loadKvSnapshot, saveKvSnapshot } from "./storage-idb.js";
import {
  SAB_TOTAL_BYTES,
  SabCommandRing,
  type PreDecodedAsset,
  type WorkerControlCmd,
  type WorkerToMainMessage,
} from "../worker/protocol.js";

const WATCHDOG_TIMEOUT_MS = 3000;
const MIN_PRESS_HOLD_MS = 75;

export interface HostRouterCallbacks {
  onSnapshot(snapshot: HostSnapshot, gpio: Array<{ lineNumber: number; mode: number; value: number; pwmDuty: number }>): void;
  onLog(entry: LogEntry): void;
  onTrace(entries: AbiTraceEntry[]): void;
  onHaptics(strengthPerMille: number, durationMs: number): void;
  onModeDetected(mode: "sab" | "jspi" | "unsupported"): void;
  onExit(exitCode: number, diagnostic: AppDiagnostic | null): void;
}

export class HostRouter {
  readonly presenter: CanvasPresenter;
  readonly audio = new BrowserAudioOutput();
  private readonly callbacks: HostRouterCallbacks;

  private worker: Worker | null = null;
  private sab: SharedArrayBuffer | null = null;
  private sabCtrl: Int32Array | null = null;
  private sabRing: SabCommandRing | null = null;
  private mode: "sab" | "jspi" | "unsupported" = "unsupported";
  private coreWasmBytes: Uint8Array | null = null;
  private languageFontTtf: Uint8Array | null = null;
  private currentBoard: BoardProfile;
  private currentPkg: LoadedAppPackage | null = null;
  private currentSnapshot: HostSnapshot | null = null;
  private locale = "en";
  private launchArguments: string[] = [];
  private volumePercent = 80;
  private muted = false;
  private traceEnabled = false;
  private watchdogTimer = 0;
  private jspiState = 0;
  private jspiRunEpochMs = 0;
  private gamepadRaf = 0;
  private prevGamepadButtons: boolean[] = [];
  private prevGamepadAxes: number[] = [];
  private gamepadConnected = false;
  private kvSaveTimer = 0;
  private logHistory: LogEntry[] = [];
  private controlWs: WebSocket | null = null;

  constructor(board: BoardProfile, presenter: CanvasPresenter, callbacks: HostRouterCallbacks) {
    this.currentBoard = board;
    this.presenter = presenter;
    this.callbacks = callbacks;
    this.detectExecutionMode();
  }

  private detectExecutionMode(): void {
    if (typeof SharedArrayBuffer !== "undefined" && self.crossOriginIsolated) {
      this.mode = "sab";
    } else if (supportsWasmJspi()) {
      this.mode = "jspi";
    } else {
      this.mode = "unsupported";
    }
    this.callbacks.onModeDetected(this.mode);
  }

  getExecutionMode(): "sab" | "jspi" | "unsupported" {
    return this.mode;
  }

  async ensureCoreLoaded(url = "./artifacts/micropixel-core.wasm"): Promise<Uint8Array> {
    if (this.coreWasmBytes) return this.coreWasmBytes;
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch micropixel-core.wasm (${resp.status}). Run 'pnpm run build:core' first.`);
    }
    this.coreWasmBytes = new Uint8Array(await resp.arrayBuffer());
    return this.coreWasmBytes;
  }

  setLanguageFontTtf(bytes: Uint8Array | null): void {
    this.languageFontTtf = bytes;
  }

  setBoard(board: BoardProfile): void {
    this.currentBoard = board;
    if (board.display) {
      this.presenter.configure(board.display.width, board.display.height, board.display.safeInset);
    }
  }

  setLocale(locale: string): void {
    this.locale = locale;
  }

  setLaunchArguments(args: string[]): void {
    this.launchArguments = args;
  }

  setVolume(percent: number, muted: boolean): void {
    this.volumePercent = percent;
    this.muted = muted;
    this.sendCmd({ type: "volume", percent, muted });
  }

  setTraceEnabled(enabled: boolean): void {
    this.traceEnabled = enabled;
    this.sendCmd({ type: "set-trace", enabled });
  }

  sendCmd(cmd: WorkerControlCmd): void {
    if (!this.worker) return;
    if (this.mode === "sab" && this.sabRing) {
      this.sabRing.push(cmd);
    } else {
      this.worker.postMessage({ type: "cmd", cmd });
    }
  }

  /** Touch tap/move/up with 75ms minimum hold floor for quick clicks. */
  private pendingTouchUpTimers = new Map<number, number>();
  private touchDownAt = new Map<number, number>();

  injectTouch(phase: number, id: number, x: number, y: number, pressure = 0): void {
    void this.audio.unlock();
    this.notifyEmbedActivity();
    if (phase === TouchPhase.MICROPIXEL_TOUCH_DOWN) {
      const prev = this.pendingTouchUpTimers.get(id);
      if (prev) clearTimeout(prev);
      this.touchDownAt.set(id, performance.now());
      this.sendCmd({ type: "touch", phase, id, x, y, pressure });
      return;
    }
    if (phase === TouchPhase.MICROPIXEL_TOUCH_UP) {
      const downTs = this.touchDownAt.get(id) ?? 0;
      const elapsed = performance.now() - downTs;
      if (elapsed < MIN_PRESS_HOLD_MS) {
        const delay = MIN_PRESS_HOLD_MS - elapsed;
        const timer = window.setTimeout(() => {
          this.pendingTouchUpTimers.delete(id);
          this.sendCmd({ type: "touch", phase, id, x, y, pressure: 0 });
        }, delay);
        this.pendingTouchUpTimers.set(id, timer);
        return;
      }
    }
    this.sendCmd({ type: "touch", phase, id, x, y, pressure });
  }

  private keyDownAt = new Map<number, number>();

  injectKey(code: number, phase: number, repeatCount = 0): void {
    void this.audio.unlock();
    this.notifyEmbedActivity();
    if (phase === KeyPhase.MICROPIXEL_KEY_DOWN_PHASE) {
      this.keyDownAt.set(code, performance.now());
      this.sendCmd({ type: "key", code, phase, repeatCount });
      return;
    }
    if (phase === KeyPhase.MICROPIXEL_KEY_UP_PHASE) {
      const elapsed = performance.now() - (this.keyDownAt.get(code) ?? 0);
      if (elapsed < MIN_PRESS_HOLD_MS) {
        window.setTimeout(() => this.sendCmd({ type: "key", code, phase, repeatCount: 0 }), MIN_PRESS_HOLD_MS - elapsed);
        return;
      }
    }
    this.sendCmd({ type: "key", code, phase, repeatCount });
  }

  private notifyEmbedActivity(): void {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ micropixelSim: "activity" }, "*");
    }
  }

  private async preDecodeAssets(pkg: LoadedAppPackage): Promise<PreDecodedAsset[]> {
    const out: PreDecodedAsset[] = [];
    let audioCtx: OfflineAudioContext | AudioContext | null = null;

    for (const asset of pkg.assets.values()) {
      const entry: PreDecodedAsset = {
        id: asset.id,
        name: asset.name,
        format: asset.format,
        rawBytes: new Uint8Array(asset.bytes),
      };
      if (asset.format === "png" || asset.format === "jpeg") {
        try {
          const blob = new Blob([asset.bytes as BlobPart], { type: asset.format === "png" ? "image/png" : "image/jpeg" });
          const bmp = await createImageBitmap(blob);
          const off = new OffscreenCanvas(bmp.width, bmp.height);
          const ctx2d = off.getContext("2d");
          if (ctx2d) {
            ctx2d.drawImage(bmp, 0, 0);
            const rgba = ctx2d.getImageData(0, 0, bmp.width, bmp.height).data;
            // Convert RGBA -> BGRA8888 (MicroPixel canonical format)
            const bgra = new Uint8Array(rgba.length);
            for (let i = 0; i < rgba.length; i += 4) {
              bgra[i] = rgba[i + 2];
              bgra[i + 1] = rgba[i + 1];
              bgra[i + 2] = rgba[i];
              bgra[i + 3] = rgba[i + 3];
            }
            entry.bitmap = { width: bmp.width, height: bmp.height, bgra };
          }
          bmp.close();
        } catch {
          // Leave undecoded; worker falls back safely
        }
      } else if (asset.format === "ogg_opus") {
        try {
          if (!audioCtx) {
            const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
            audioCtx = new Ctx();
          }
          const copy = asset.bytes.slice().buffer;
          const decoded = await audioCtx.decodeAudioData(copy);
          const len = decoded.length;
          const mono = new Int16Array(len);
          const ch0 = decoded.getChannelData(0);
          const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;
          for (let i = 0; i < len; i++) {
            const s = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
            mono[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
          }
          entry.audio = { sampleRate: decoded.sampleRate, monoSamples: mono };
        } catch {
          // Fallback silence if browser cannot decode Ogg Opus
        }
      }
      out.push(entry);
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
    }
    return out;
  }

  terminate(): void {
    clearInterval(this.watchdogTimer);
    cancelAnimationFrame(this.gamepadRaf);
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.sab = null;
    this.sabCtrl = null;
    this.sabRing = null;
    this.audio.reset();
  }

  async launchApp(pkg: LoadedAppPackage): Promise<void> {
    if (this.mode === "unsupported") {
      throw new Error("This browser lacks both SharedArrayBuffer (COOP/COEP) and WebAssembly JSPI.");
    }
    this.terminate();
    this.currentPkg = pkg;
    this.logHistory = [];

    const coreBytes = await this.ensureCoreLoaded();
    if (this.currentBoard.display) {
      this.presenter.configure(
        this.currentBoard.display.width,
        this.currentBoard.display.height,
        this.currentBoard.display.safeInset,
      );
    }

    const [initialKv, decodedAssets] = await Promise.all([
      loadKvSnapshot(this.currentBoard.id, pkg.appId),
      this.preDecodeAssets(pkg),
    ]);

    const worker = new Worker(new URL("../worker/guest.worker.ts", import.meta.url), { type: "module" });
    this.worker = worker;

    if (this.mode === "sab") {
      this.sab = new SharedArrayBuffer(SAB_TOTAL_BYTES);
      this.sabCtrl = new Int32Array(this.sab, 0, 8);
      this.sabRing = new SabCommandRing(this.sab);
    }

    worker.onmessage = (ev: MessageEvent<WorkerToMainMessage>) => {
      const m = ev.data;
      switch (m.type) {
        case "frame":
          requestAnimationFrame(() => {
            if (this.worker !== worker) return;
            this.presenter.presentDirty(m.x, m.y, m.width, m.height, new Uint8Array(m.rgba));
            this.sendCmd({ type: "frame-ack" });
          });
          break;
        case "audio":
          this.audio.pushPcm(new Int16Array(m.samples), m.sampleRate);
          break;
        case "log":
          this.logHistory.push(m.entry);
          if (this.logHistory.length > 2000) this.logHistory.shift();
          this.callbacks.onLog(m.entry);
          break;
        case "trace":
          this.callbacks.onTrace(m.entries);
          break;
        case "snapshot":
          this.currentSnapshot = m.snapshot;
          this.callbacks.onSnapshot(m.snapshot, m.gpio);
          break;
        case "kv-persist":
          clearTimeout(this.kvSaveTimer);
          this.kvSaveTimer = window.setTimeout(() => {
            if (this.currentPkg) {
              void saveKvSnapshot(this.currentBoard.id, this.currentPkg.appId, m.entries);
            }
          }, 150);
          break;
        case "haptics":
          this.callbacks.onHaptics(m.strengthPerMille, m.durationMs);
          break;
        case "worker-state":
          this.jspiState = m.state;
          if (m.state === WORKER_STATE_RUNNING) {
            this.jspiRunEpochMs = Date.now();
          }
          break;
        case "exit":
          clearInterval(this.watchdogTimer);
          this.callbacks.onExit(m.exitCode, m.diagnostic);
          break;
      }
    };

    worker.onerror = (err) => {
      const diag: AppDiagnostic = {
        appId: pkg.appId,
        phase: "runtime",
        code: "worker_error",
        detail: err.message || "Unhandled Worker error",
      };
      this.terminate();
      this.callbacks.onExit(-1, diag);
    };

    // Start 250ms heartbeat watchdog monitor:
    // Only trips if Guest stays in WORKER_STATE_RUNNING with ZERO ABI checkpoints (heartbeat unchanged)
    // for >= 3000ms continuously (e.g. infinite loop like watchdog_spin).
    this.jspiState = WORKER_STATE_IDLE;
    this.jspiRunEpochMs = Date.now();
    let lastHeartbeat = this.sabCtrl ? Atomics.load(this.sabCtrl, SAB_HEARTBEAT_INDEX) : 0;
    let lastProgressMs = Date.now();
    this.watchdogTimer = window.setInterval(() => {
      if (this.worker !== worker) return;
      const now = Date.now();
      let stuck = false;
      if (this.mode === "sab" && this.sabCtrl) {
        const st = Atomics.load(this.sabCtrl, SAB_STATE_INDEX);
        const hb = Atomics.load(this.sabCtrl, SAB_HEARTBEAT_INDEX);
        if (st !== WORKER_STATE_RUNNING) {
          lastHeartbeat = hb;
          lastProgressMs = now;
        } else if (hb !== lastHeartbeat) {
          lastHeartbeat = hb;
          lastProgressMs = now;
        } else if (now - lastProgressMs >= WATCHDOG_TIMEOUT_MS) {
          stuck = true;
        }
      } else {
        if (this.jspiState !== WORKER_STATE_RUNNING) {
          this.jspiRunEpochMs = now;
        } else if (now - this.jspiRunEpochMs >= WATCHDOG_TIMEOUT_MS) {
          stuck = true;
        }
      }
      if (stuck) {
        const diag: AppDiagnostic = {
          appId: pkg.appId,
          phase: "watchdog",
          code: "watchdog_timeout",
          detail: `Guest exceeded ${WATCHDOG_TIMEOUT_MS}ms continuous execution budget without reaching an ABI checkpoint.`,
        };
        this.terminate();
        this.callbacks.onLog({
          sequence: this.logHistory.length + 1,
          timestampUs: 0,
          level: 4,
          source: "host",
          appId: pkg.appId,
          message: diag.detail,
        });
        this.callbacks.onExit(-1, diag);
      }
    }, 250);

    worker.postMessage({
      type: "launch",
      mode: this.mode,
      sab: this.sab ?? undefined,
      board: this.currentBoard,
      coreWasmBytes: coreBytes.slice(),
      appId: pkg.appId,
      title: pkg.title,
      version: pkg.version,
      pinnedMemory: pkg.pinnedMemory,
      guestWasmBytes: pkg.wasmBytes.slice(),
      assets: decodedAssets,
      locale: this.locale,
      launchArguments: this.launchArguments,
      initialKv,
      languageFontTtf: this.languageFontTtf ? this.languageFontTtf.slice() : null,
      volumePercent: this.volumePercent,
      muted: this.muted,
      traceEnabled: this.traceEnabled,
    });

    this.startGamepadPolling();
  }

  private startGamepadPolling(): void {
    cancelAnimationFrame(this.gamepadRaf);
    const buttonMap: Array<[number, number]> = [
      [0, KeyCode.MICROPIXEL_KEY_GAMEPAD_SOUTH],
      [1, KeyCode.MICROPIXEL_KEY_GAMEPAD_EAST],
      [2, KeyCode.MICROPIXEL_KEY_GAMEPAD_WEST],
      [3, KeyCode.MICROPIXEL_KEY_GAMEPAD_NORTH],
      [12, KeyCode.MICROPIXEL_KEY_UP],
      [13, KeyCode.MICROPIXEL_KEY_DOWN],
      [14, KeyCode.MICROPIXEL_KEY_LEFT],
      [15, KeyCode.MICROPIXEL_KEY_RIGHT],
      [9, KeyCode.MICROPIXEL_KEY_MENU],
    ];
    const axisMap: Array<[number, number]> = [
      [0, InputAxis.MICROPIXEL_AXIS_LEFT_X],
      [1, InputAxis.MICROPIXEL_AXIS_LEFT_Y],
      [2, InputAxis.MICROPIXEL_AXIS_RIGHT_X],
      [3, InputAxis.MICROPIXEL_AXIS_RIGHT_Y],
    ];

    const poll = () => {
      if (!this.worker) return;
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      const pad = pads.find((p) => p && p.connected) ?? null;
      if (Boolean(pad) !== this.gamepadConnected) {
        this.gamepadConnected = Boolean(pad);
        this.sendCmd({ type: "gamepad", connected: this.gamepadConnected });
      }
      if (pad) {
        for (const [idx, keyCode] of buttonMap) {
          const pressed = Boolean(pad.buttons[idx]?.pressed);
          if (pressed !== Boolean(this.prevGamepadButtons[idx])) {
            this.prevGamepadButtons[idx] = pressed;
            this.sendCmd({
              type: "key",
              code: keyCode,
              phase: pressed ? KeyPhase.MICROPIXEL_KEY_DOWN_PHASE : KeyPhase.MICROPIXEL_KEY_UP_PHASE,
              repeatCount: 0,
            });
          }
        }
        for (const [idx, axisId] of axisMap) {
          const raw = pad.axes[idx] ?? 0;
          const val = Math.abs(raw) < 0.08 ? 0 : Math.round(raw * 32767);
          if (val !== (this.prevGamepadAxes[idx] ?? 0)) {
            this.prevGamepadAxes[idx] = val;
            this.sendCmd({ type: "axis", axis: axisId, value: val, deviceId: 0 });
          }
        }
      }
      this.gamepadRaf = requestAnimationFrame(poll);
    };
    this.gamepadRaf = requestAnimationFrame(poll);
  }

  /** Connects to local `micropixel sim` WS control channel so `--transport sim` CLI can drive the browser tab. */
  connectLocalControlBridge(onReloadApp: (url: string) => Promise<void>): void {
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${location.host}/ws/control`;
    try {
      const ws = new WebSocket(wsUrl);
      this.controlWs = ws;
      ws.onmessage = async (ev) => {
        try {
          const req = JSON.parse(String(ev.data)) as {
            id?: string;
            op: string;
            params?: Record<string, unknown>;
          };
          const reply = (ok: boolean, result: unknown) => {
            if (ws.readyState === WebSocket.OPEN && req.id) {
              ws.send(JSON.stringify({ id: req.id, ok, result }));
            }
          };
          switch (req.op) {
            case "reload":
              if (typeof req.params?.url === "string") {
                await onReloadApp(req.params.url);
              }
              reply(true, { reloaded: true });
              break;
            case "device.status":
              reply(true, this.currentSnapshot ?? { boardId: this.currentBoard.id, lifecycle: "idle" });
              break;
            case "app.last_error":
              reply(true, this.currentSnapshot?.lastAppDiagnostic ?? null);
              break;
            case "logs.read": {
              const after = Number(req.params?.afterSequence ?? 0);
              const src = String(req.params?.source ?? "all");
              const entries = this.logHistory.filter(
                (e) => e.sequence > after && (src === "all" || e.source === src),
              );
              reply(true, {
                appSessionId: this.currentSnapshot?.sessionId ?? "sim-session-1",
                entries,
                nextSequence:
                  entries.length > 0 ? entries[entries.length - 1].sequence : after,
              });
              break;
            }
            case "screen.capture": {
              const shot = await this.presenter.capturePngWithHash();
              const buf = new Uint8Array(await shot.blob.arrayBuffer());
              let bin = "";
              for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
              reply(true, {
                width: shot.width,
                height: shot.height,
                sha256: shot.sha256,
                pngBase64: btoa(bin),
              });
              break;
            }
            case "input.sequence": {
              const ops = (req.params?.operations as Array<Record<string, unknown>>) ?? [];
              for (const op of ops) {
                const delay = Number(op.delayMs ?? 0);
                if (delay > 0) await new Promise((r) => setTimeout(r, delay));
                if (op.type === "touch") {
                  this.sendCmd({
                    type: "touch",
                    phase: parseTouchPhase(String(op.phase)),
                    id: Number(op.id ?? 0),
                    x: Number(op.x ?? 0),
                    y: Number(op.y ?? 0),
                    pressure: Number(op.pressurePerMille ?? 0),
                  });
                } else if (op.type === "key") {
                  this.sendCmd({
                    type: "key",
                    code: parseKeyCode(String(op.code)),
                    phase: parseKeyPhase(String(op.phase)),
                    repeatCount: Number(op.repeatCount ?? 0),
                  });
                }
              }
              reply(true, { executed: ops.length });
              break;
            }
            default:
              reply(false, { error: "unsupported_command" });
          }
        } catch {
          // Ignore malformed control frames
        }
      };
    } catch {
      // No local CLI server attached (pure static hosting mode)
    }
  }
}
