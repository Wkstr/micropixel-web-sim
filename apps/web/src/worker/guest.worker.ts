// SPDX-License-Identifier: Apache-2.0
// Isolated Guest Execution Web Worker.
// Runs Guest native .wasm + micropixel-core.wasm with:
// - SAB + Atomics.wait primary path (or automatic WebAssembly JSPI fallback)
// - 1-in-flight + 1-pending dirty-rect frame backpressure (Transferable ArrayBuffer)
// - Periodic AudioMixer/Opus/PCM block rendering to AudioWorklet
// - RuntimeSnapshotPolicy throttled diagnostic reporting

import {
  CoreWasmBridge,
  JspiWaitChannel,
  MicroPixelHost,
  PixelFormat,
  RuntimeSnapshotPolicy,
  SabWaitChannel,
  normalizeAssetFormat,
  type AppAssetEntry,
  type LoadedAppPackage,
} from "@micropixel/sim-core";
import {
  CAMERA_SAB_HEADER_BYTES,
  SabCommandRing,
  type MainToWorkerMessage,
  type PreDecodedAsset,
  type WorkerControlCmd,
  type WorkerLaunchMessage,
  type WorkerToMainMessage,
} from "./protocol.js";

const ctx = self as unknown as DedicatedWorkerGlobalScope;

let host: MicroPixelHost | null = null;
let sabRing: SabCommandRing | null = null;
let cameraSabCtrl: Int32Array | null = null;
let cameraSabPixels: Uint8Array | null = null;
let lastCameraSeq = 0;
let jspiChannel: JspiWaitChannel | null = null;
const jspiQueue: WorkerControlCmd[] = [];

// 1-in-flight + 1-pending backpressure state
let frameInFlight = false;
let pendingDirty: { x: number; y: number; width: number; height: number; frameCount: number; frameUs: number } | null =
  null;

// Audio & trace pumping state
let lastAudioPumpMs = 0;
let lastTraceSeq = 0;
let lastTracePostMs = 0;
const snapshotPolicy = new RuntimeSnapshotPolicy(250);

function post(msg: WorkerToMainMessage, transfer: Transferable[] = []): void {
  ctx.postMessage(msg, transfer);
}

function mergeRect(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
) {
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function flushPendingFrame(): void {
  if (!host || frameInFlight || !pendingDirty) return;
  const d = pendingDirty;
  pendingDirty = null;
  const rgba = host.core.copyDirtyRgba(d.x, d.y, d.width, d.height);
  if (!rgba) return;
  frameInFlight = true;
  const rgbaBuf = rgba.buffer as ArrayBuffer;
  post(
    {
      type: "frame",
      x: d.x,
      y: d.y,
      width: d.width,
      height: d.height,
      rgba: rgbaBuf,
      frameCount: d.frameCount,
      frameUs: d.frameUs,
    },
    [rgbaBuf],
  );
}

function pumpAudio(): void {
  if (!host || !host.board.audio.supported) return;
  const now = performance.now();
  if (lastAudioPumpMs === 0) {
    lastAudioPumpMs = now;
    return;
  }
  const elapsedMs = Math.min(60, now - lastAudioPumpMs);
  if (elapsedMs < 15) return;
  const frames = Math.max(128, Math.round((elapsedMs * host.audio.sampleRate) / 1000));
  lastAudioPumpMs = now;
  const block = host.audio.renderBlock(frames);
  if (block.active) {
    const sampleBuf = block.samples.buffer as ArrayBuffer;
    post(
      {
        type: "audio",
        sampleRate: host.audio.sampleRate,
        samples: sampleBuf,
      },
      [sampleBuf],
    );
  }
}

function publishSnapshotIfDue(force = false): void {
  if (!host) return;
  const now = performance.now();
  const snap = host.getSnapshot();
  if (snapshotPolicy.shouldPublish(now, snap.generation, force)) {
    snapshotPolicy.recordPublished(now, snap.generation);
    const gpio = host.virtualPeripherals.getGpioSnapshot().map((g) => ({
      lineNumber: g.lineNumber,
      mode: g.mode,
      value: g.value,
      pwmDuty: g.pwmDuty,
    }));
    post({ type: "snapshot", snapshot: snap, gpio });
  }
  if (host.trace.isEnabled() && (force || now - lastTracePostMs >= 200)) {
    const entries = host.trace.drain(lastTraceSeq);
    if (entries.length > 0) {
      lastTraceSeq = entries[entries.length - 1].sequence;
      lastTracePostMs = now;
      // Cap per-batch payload to keep DevTools snappy even under 60 FPS loops
      post({ type: "trace", entries: entries.length > 120 ? entries.slice(-120) : entries });
    }
  }
}

function applyCommand(cmd: WorkerControlCmd): void {
  if (!host) return;
  switch (cmd.type) {
    case "touch":
      host.injectTouch(cmd.phase, cmd.id, cmd.x, cmd.y, cmd.pressure);
      break;
    case "key":
      host.injectKey(cmd.code, cmd.phase, cmd.repeatCount);
      break;
    case "axis":
      host.injectAxis(cmd.axis, cmd.value, cmd.deviceId);
      break;
    case "sensor":
      host.virtualPeripherals.setSensorValues(cmd.kind, cmd.values);
      break;
    case "gpio":
      host.virtualPeripherals.setVirtualGpioInput(cmd.lineNumber, cmd.level);
      break;
    case "power":
      host.virtualPeripherals.setPowerState(cmd.batteryPercent, cmd.usbConnected);
      break;
    case "gamepad":
      host.virtualPeripherals.setGamepadConnected(cmd.connected);
      break;
    case "volume":
      host.audio.setMasterVolume(cmd.percent, cmd.muted);
      break;
    case "suspend":
      host.suspend();
      publishSnapshotIfDue(true);
      break;
    case "resume":
      host.resume();
      publishSnapshotIfDue(true);
      break;
    case "stop":
      host.requestStop();
      break;
    case "frame-ack":
      frameInFlight = false;
      flushPendingFrame();
      break;
    case "set-trace":
      host.trace.setEnabled(cmd.enabled);
      break;
    case "request-snapshot":
      publishSnapshotIfDue(true);
      break;
  }
}

function pollExternalCommands(): void {
  if (sabRing) {
    const cmds = sabRing.drain();
    for (const c of cmds) applyCommand(c);
  }
  if (cameraSabCtrl && cameraSabPixels && host) {
    const seq = Atomics.load(cameraSabCtrl, 0);
    if (seq !== lastCameraSeq) {
      lastCameraSeq = seq;
      const active = Atomics.load(cameraSabCtrl, 3);
      if (active === 0) {
        host.virtualPeripherals.setExternalCameraFrame(null);
      } else {
        const w = Atomics.load(cameraSabCtrl, 1);
        const h = Atomics.load(cameraSabCtrl, 2);
        const bytes = w * h * 4;
        if (w > 0 && h > 0 && bytes <= cameraSabPixels.byteLength) {
          host.virtualPeripherals.setExternalCameraFrame({
            rgba: cameraSabPixels.slice(0, bytes),
            width: w,
            height: h,
            timestampMs: performance.now(),
          });
        }
      }
    }
  }
  while (jspiQueue.length > 0) {
    applyCommand(jspiQueue.shift()!);
  }
  pumpAudio();
  publishSnapshotIfDue(false);
}

function scaleBgraNearest(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  if (srcW === dstW && srcH === dstH) return src;
  const dst = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.floor((y * srcH) / dstH);
    for (let x = 0; x < dstW; x++) {
      const sx = Math.floor((x * srcW) / dstW);
      const si = (sy * srcW + sx) * 4;
      const di = (y * dstW + x) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3];
    }
  }
  return dst;
}

async function launch(msg: WorkerLaunchMessage): Promise<void> {
  const core = CoreWasmBridge.instantiate(msg.coreWasmBytes);
  const preDecodedMap = new Map<number, PreDecodedAsset>();
  const assetsMap = new Map<number, AppAssetEntry>();
  for (const a of msg.assets) {
    preDecodedMap.set(a.id, a);
    assetsMap.set(a.id, {
      id: a.id,
      name: a.name,
      format: normalizeAssetFormat(a.format),
      bytes: a.rawBytes,
      width: a.bitmap?.width,
      height: a.bitmap?.height,
    });
  }

  let waitChannel;
  cameraSabCtrl = null;
  cameraSabPixels = null;
  lastCameraSeq = 0;
  if (msg.mode === "sab" && msg.sab) {
    sabRing = new SabCommandRing(msg.sab);
    waitChannel = new SabWaitChannel(msg.sab, pollExternalCommands);
    if (msg.cameraSab) {
      cameraSabCtrl = new Int32Array(msg.cameraSab, 0, 4);
      cameraSabPixels = new Uint8Array(msg.cameraSab, CAMERA_SAB_HEADER_BYTES);
    }
  } else {
    jspiChannel = new JspiWaitChannel(pollExternalCommands, (state) => {
      post({ type: "worker-state", state });
    });
    waitChannel = jspiChannel;
  }

  host = new MicroPixelHost({
    board: msg.board,
    core,
    waitChannel,
    locale: msg.locale,
    launchArguments: msg.launchArguments,
    initialKv: msg.initialKv,
    kvPersist: {
      onMutate(entries) {
        post({ type: "kv-persist", entries });
      },
    },
    decodeImage(asset, scaleNum, scaleDen) {
      const pre = preDecodedMap.get(asset.id);
      if (!pre?.bitmap) return null;
      const dstW = Math.max(1, Math.round((pre.bitmap.width * scaleNum) / scaleDen));
      const dstH = Math.max(1, Math.round((pre.bitmap.height * scaleNum) / scaleDen));
      const pixels = scaleBgraNearest(pre.bitmap.bgra, pre.bitmap.width, pre.bitmap.height, dstW, dstH);
      return {
        width: dstW,
        height: dstH,
        pixelFormat: PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGRA8888,
        pixels,
      };
    },
    decodeOpus(oggBytes) {
      for (const pre of preDecodedMap.values()) {
        if (pre.rawBytes === oggBytes && pre.audio) {
          return pre.audio;
        }
      }
      return null;
    },
    onFrame(frame) {
      const d = frame.dirty;
      if (frameInFlight) {
        if (pendingDirty) {
          const merged = mergeRect(pendingDirty, d);
          pendingDirty = { ...merged, frameCount: frame.frameCount, frameUs: frame.frameUs };
        } else {
          pendingDirty = {
            x: d.x,
            y: d.y,
            width: d.width,
            height: d.height,
            frameCount: frame.frameCount,
            frameUs: frame.frameUs,
          };
        }
      } else {
        frameInFlight = true;
        const frameBuf = frame.rgba.buffer as ArrayBuffer;
        post(
          {
            type: "frame",
            x: d.x,
            y: d.y,
            width: d.width,
            height: d.height,
            rgba: frameBuf,
            frameCount: frame.frameCount,
            frameUs: frame.frameUs,
          },
          [frameBuf],
        );
      }
      pumpAudio();
      publishSnapshotIfDue(false);
    },
    onHapticsVisual(strengthPerMille, durationMs) {
      post({ type: "haptics", strengthPerMille, durationMs });
    },
  });

  if (msg.languageFontTtf && msg.languageFontTtf.byteLength > 0) {
    core.installLanguageTtf(msg.languageFontTtf);
  }
  host.audio.setMasterVolume(msg.volumePercent, msg.muted);
  host.trace.setEnabled(msg.traceEnabled);
  host.logs.subscribe((entry) => {
    post({ type: "log", entry });
  });

  post({ type: "ready", mode: msg.mode });
  publishSnapshotIfDue(true);

  const pkg: LoadedAppPackage = {
    appId: msg.appId,
    title: msg.title,
    version: msg.version,
    pinnedMemory: msg.pinnedMemory,
    wasmBytes: msg.guestWasmBytes,
    assets: assetsMap,
    sourceLabel: msg.appId,
  };

  const result = await host.runApp(pkg);
  publishSnapshotIfDue(true);
  post({ type: "exit", exitCode: result.exitCode, diagnostic: result.diagnostic });
}

ctx.onmessage = (ev: MessageEvent<MainToWorkerMessage>) => {
  const data = ev.data;
  if (data.type === "launch") {
    void launch(data);
  } else if (data.type === "cmd") {
    jspiQueue.push(data.cmd);
    jspiChannel?.notify();
  } else if (data.type === "camera-frame" && host) {
    if (!data.rgba || data.width <= 0 || data.height <= 0) {
      host.virtualPeripherals.setExternalCameraFrame(null);
    } else {
      host.virtualPeripherals.setExternalCameraFrame({
        rgba: new Uint8Array(data.rgba),
        width: data.width,
        height: data.height,
        timestampMs: performance.now(),
      });
    }
  }
};
