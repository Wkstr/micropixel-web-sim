// SPDX-License-Identifier: Apache-2.0
// Node.js headless Scenario Runner & CLI.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AppClock,
  CoreWasmBridge,
  DEFAULT_BOARD_ID,
  HeadlessWaitChannel,
  ManualClockSource,
  MicroPixelHost,
  PixelFormat,
  PocketLuaHost,
  ScenarioDriver,
  getBoardProfile,
  isCcappArchive,
  loadAppBuffer,
  parseCcappArchive,
  type LoadedAppPackage,
  type PocketImuSample,
  type ScenarioSpec,
  type ScenarioVerdict,
} from "@micropixel/sim-core";
import { decodePngToBgra, encodeRgbaToPng } from "./png-encoder.js";

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function scaleBgra(src: Uint8Array, srcW: number, srcH: number, dstW: number, dstH: number): Uint8Array {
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

export async function runHeadlessScenario(options: {
  coreWasmBytes: Uint8Array;
  pkg: LoadedAppPackage;
  spec: ScenarioSpec;
  outDir?: string;
}): Promise<ScenarioVerdict> {
  const board = getBoardProfile(options.spec.board ?? DEFAULT_BOARD_ID);
  const core = CoreWasmBridge.instantiate(options.coreWasmBytes);
  const manualClock = new ManualClockSource();
  const clock = new AppClock(manualClock);
  const driver = new ScenarioDriver(options.spec, manualClock, sha256Hex);

  let hostRef: MicroPixelHost | null = null;
  const waitChannel = new HeadlessWaitChannel(
    (timeoutUs) => driver.step(hostRef!, timeoutUs),
    () => driver.poll(hostRef!),
  );

  const host = new MicroPixelHost({
    board,
    core,
    waitChannel,
    clock,
    locale: options.spec.locale ?? "en",
    launchArguments: options.spec.launchArguments ?? [],
    deterministicSeed: options.spec.deterministicSeed ?? 0x1337c0de,
    onFrame() {
      // Simulate realistic 0.5ms frame compositing cost so benchmarks never divide by zero
      manualClock.advanceUs(500n);
    },
    decodeImage(asset, scaleNum, scaleDen) {
      if (asset.format === "png") {
        const decoded = decodePngToBgra(asset.bytes);
        if (!decoded) return null;
        const dstW = Math.max(1, Math.round((decoded.width * scaleNum) / scaleDen));
        const dstH = Math.max(1, Math.round((decoded.height * scaleNum) / scaleDen));
        return {
          width: dstW,
          height: dstH,
          pixelFormat: PixelFormat.MICROPIXEL_PIXEL_FORMAT_BGRA8888,
          pixels: scaleBgra(decoded.bgra, decoded.width, decoded.height, dstW, dstH),
        };
      }
      return null;
    },
  });
  hostRef = host;

  const { exitCode, diagnostic } = await host.runApp(options.pkg);
  const snap = host.getSnapshot();

  // If the app rendered frames and exited cleanly before any scheduled screenshot fired (e.g. benchmarks),
  // capture the final rendered framebuffer so golden-frame verification always has deterministic coverage.
  if (driver.captures.length === 0 && snap.graphics.frameCount > 0) {
    const rgba = host.core.copyFullRgba();
    if (rgba) {
      driver.captures.push({
        id: "final",
        width: host.core.width,
        height: host.core.height,
        rgba,
        sha256: sha256Hex(rgba),
      });
    }
  }

  const failures = [...driver.failures];

  if (options.spec.expectExitCode !== undefined && options.spec.expectExitCode !== null) {
    if (exitCode !== options.spec.expectExitCode) {
      failures.push(
        `Expected exit code ${options.spec.expectExitCode}, got ${exitCode}${diagnostic ? ` (${diagnostic.code}: ${diagnostic.detail})` : ""}`,
      );
    }
  }
  if (options.spec.expectMinFrames !== undefined && snap.graphics.frameCount < options.spec.expectMinFrames) {
    failures.push(`Expected at least ${options.spec.expectMinFrames} frames, got ${snap.graphics.frameCount}`);
  }

  if (options.outDir) {
    fs.mkdirSync(options.outDir, { recursive: true });
    for (const cap of driver.captures) {
      const png = encodeRgbaToPng(cap.rgba, cap.width, cap.height);
      fs.writeFileSync(path.join(options.outDir, `${cap.id}.png`), png);
    }
    const logLines = host.logs.all().map((e) => JSON.stringify(e)).join("\n");
    fs.writeFileSync(path.join(options.outDir, "logs.jsonl"), logLines + (logLines ? "\n" : ""), "utf-8");
  }

  const verdict: ScenarioVerdict = {
    passed: failures.length === 0,
    scenarioName: options.spec.name ?? options.pkg.appId,
    boardId: board.id,
    appId: options.pkg.appId,
    exitCode,
    frameCount: snap.graphics.frameCount,
    failures,
    captures: driver.captures.map((c) => ({ id: c.id, width: c.width, height: c.height, sha256: c.sha256 })),
    logCount: host.logs.all().length,
  };

  if (options.outDir) {
    fs.writeFileSync(path.join(options.outDir, "verdict.json"), JSON.stringify(verdict, null, 2) + "\n", "utf-8");
  }
  return verdict;
}

export async function runHeadlessPocketLuaScenario(options: {
  pocketWasmBytes: Uint8Array;
  ccappBytes: Uint8Array;
  fileName: string;
  spec: ScenarioSpec;
  outDir?: string;
}): Promise<ScenarioVerdict> {
  const board = getBoardProfile(options.spec.board ?? DEFAULT_BOARD_ID);
  const physW = board.display?.width ?? 800;
  const physH = board.display?.height ?? 1280;
  const app = parseCcappArchive(options.ccappBytes, options.fileName);

  const logs: Array<{ sequence: number; level: number; source: string; message: string }> = [];
  const failures: string[] = [];
  const captures: Array<{ id: string; width: number; height: number; rgba: Uint8Array; sha256: string }> = [];
  const imu: PocketImuSample = { axG: 0, ayG: 0, azG: 1, gxDps: 0, gyDps: 0, gzDps: 0 };

  const host = new PocketLuaHost(options.pocketWasmBytes, {
    boardId: board.id,
    physicalWidth: physW,
    physicalHeight: physH,
    viewportMode: "auto",
    callbacks: {
      onLog(level, message) {
        logs.push({ sequence: logs.length + 1, level, source: "app", message });
      },
      onError(stage, message) {
        failures.push(`lua ${stage}: ${message}`);
      },
      getImu: () => ({ ...imu }),
      getBattery: () => ({ percent: 85, charging: false, mv: 4050 }),
    },
  });

  try {
    host.loadApp(app);
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }

  for (const op of options.spec.operations ?? []) {
    if (!host.isRunning) break;
    const delayMs = Math.max(0, Number((op as { delayMs?: number }).delayMs ?? 0));
    if (op.type === "wait") {
      const steps = Math.max(1, Math.ceil(delayMs / 25));
      const dt = delayMs / steps;
      for (let i = 0; i < steps; i++) host.step(dt);
    } else if (op.type === "touch") {
      if (op.phase === "down") host.sendPointerDown(op.x, op.y);
      else if (op.phase === "move") host.sendPointerMove(op.x, op.y);
      else if (op.phase === "up" || op.phase === "cancel") host.sendPointerUp(op.x, op.y);
      if (delayMs > 0) host.step(delayMs);
    } else if (op.type === "key") {
      if (op.phase === "down") {
        const dirMap: Record<string, "left" | "right" | "up" | "down"> = {
          left: "left",
          right: "right",
          up: "up",
          down: "down",
        };
        const dir = dirMap[String(op.code ?? "").toLowerCase()];
        if (dir) {
          host.sendSwipe(dir);
        } else if (String(op.code ?? "").toLowerCase() === "confirm") {
          host.sendTap(Math.floor(physW / 2), Math.floor(physH / 2));
        }
      }
      if (delayMs > 0) host.step(delayMs);
    } else if (op.type === "sensor" && op.kind === "accel" && Array.isArray(op.values)) {
      imu.axG = (op.values[0] ?? 0) / 9.80665;
      imu.ayG = (op.values[1] ?? 0) / 9.80665;
      imu.azG = (op.values[2] ?? 9.80665) / 9.80665;
      if (delayMs > 0) host.step(delayMs);
    } else if (op.type === "screenshot") {
      if (delayMs > 0) host.step(delayMs);
      const rgba = new Uint8Array(host.framebuffer);
      captures.push({
        id: op.id || `frame-${captures.length + 1}`,
        width: physW,
        height: physH,
        rgba,
        sha256: sha256Hex(rgba),
      });
    } else if (op.type === "stop") {
      break;
    }
  }

  if (captures.length === 0 && host.framesRendered > 0) {
    const rgba = new Uint8Array(host.framebuffer);
    captures.push({ id: "frame", width: physW, height: physH, rgba, sha256: sha256Hex(rgba) });
  }
  const frameCount = host.framesRendered;
  host.unload();

  if (options.outDir) {
    fs.mkdirSync(options.outDir, { recursive: true });
    for (const cap of captures) {
      const png = encodeRgbaToPng(cap.rgba, cap.width, cap.height);
      fs.writeFileSync(path.join(options.outDir, `${cap.id}.png`), png);
    }
    const logLines = logs.map((e) => JSON.stringify(e)).join("\n");
    fs.writeFileSync(path.join(options.outDir, "logs.jsonl"), logLines + (logLines ? "\n" : ""), "utf-8");
  }

  const verdict: ScenarioVerdict = {
    passed: failures.length === 0,
    scenarioName: options.spec.name ?? app.appId,
    boardId: board.id,
    appId: app.appId,
    exitCode: failures.length === 0 ? 0 : 1,
    frameCount,
    failures,
    captures: captures.map((c) => ({ id: c.id, width: c.width, height: c.height, sha256: c.sha256 })),
    logCount: logs.length,
  };

  if (options.outDir) {
    fs.writeFileSync(path.join(options.outDir, "verdict.json"), JSON.stringify(verdict, null, 2) + "\n", "utf-8");
  }
  return verdict;
}

// Standalone CLI entry when invoked directly
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const appPath = getArg("--app");
  const scenarioPath = getArg("--scenario");
  const outDir = getArg("--out");
  const board = getArg("--board");
  const corePath =
    getArg("--core") ??
    path.resolve(import.meta.dirname, "../../../artifacts/micropixel-core.wasm");
  const pocketWasmPath =
    getArg("--pocket-wasm") ??
    path.resolve(import.meta.dirname, "../../../artifacts/pocket-lua.wasm");

  if (!appPath) {
    console.error("Usage: node run-scenario.js --app <file.ccapp|file.wasm|file.mpxsim> [--board <id>] [--scenario <file.json>] [--out <dir>]");
    process.exit(2);
  }
  const appBytes = new Uint8Array(fs.readFileSync(appPath));
  const spec: ScenarioSpec = scenarioPath
    ? (JSON.parse(fs.readFileSync(scenarioPath, "utf-8")) as ScenarioSpec)
    : {
        name: path.basename(appPath),
        board: board ?? DEFAULT_BOARD_ID,
        operations: [
          { type: "wait", delayMs: 250 },
          { type: "screenshot", id: "initial", delayMs: 50 },
          { type: "stop", delayMs: 50 },
        ],
        expectExitCode: 0,
      };
  if (board) spec.board = board;

  if (appPath.toLowerCase().endsWith(".ccapp") || isCcappArchive(appBytes)) {
    const pocketWasmBytes = new Uint8Array(fs.readFileSync(pocketWasmPath));
    const verdict = await runHeadlessPocketLuaScenario({
      pocketWasmBytes,
      ccappBytes: appBytes,
      fileName: path.basename(appPath),
      spec,
      outDir,
    });
    console.log(JSON.stringify(verdict, null, 2));
    process.exit(verdict.passed ? 0 : 1);
  }

  const coreBytes = new Uint8Array(fs.readFileSync(corePath));
  const pkg = loadAppBuffer(appBytes, path.basename(appPath));
  const verdict = await runHeadlessScenario({ coreWasmBytes: coreBytes, pkg, spec, outDir });
  console.log(JSON.stringify(verdict, null, 2));
  process.exit(verdict.passed ? 0 : 1);
}
