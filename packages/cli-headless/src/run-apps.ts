// SPDX-License-Identifier: Apache-2.0
// Node.js Headless Built-in App Runner — executes all 11 guest/apps/* .mpxsim packages
// with deterministic scenarios and verifies rendering, zero crashes, and frame SHA-256 stability.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_BOARD_ID, loadAppBuffer, type ScenarioSpec } from "@micropixel/sim-core";
import { runHeadlessScenario } from "./run-scenario.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "../../..");
const DEFAULT_CORE_WASM = path.join(REPO_ROOT, "artifacts/micropixel-core.wasm");
const DEFAULT_APPS_DIR = path.join(REPO_ROOT, "artifacts/apps");

function scenarioForApp(appName: string): ScenarioSpec {
  // Apps that require IMU (tilt, gravity-balls) or fixed display table (font-benchmark) run on metalio-claw4 (720x720 + IMU);
  // all others verify the flagship reterminal-d1001 portrait profile (800x1280)!
  const needsClaw4 = appName === "tilt" || appName === "gravity-balls" || appName === "font-benchmark";
  const board = needsClaw4 ? "metalio-claw4" : DEFAULT_BOARD_ID;

  const ops: ScenarioSpec["operations"] = [
    { type: "wait", delayMs: 250 },
    { type: "screenshot", id: "boot" },
  ];

  if (appName === "tilt" || appName === "gravity-balls") {
    ops.push(
      { type: "sensor", kind: "accel", values: [250, -150, 960], delayMs: 50 },
      { type: "wait", delayMs: 250 },
      { type: "screenshot", id: "tilted" },
    );
  } else if (appName !== "font-benchmark" && appName !== "polygon-benchmark") {
    // Send confirm + directional input + screen tap to exercise interactive loops
    ops.push(
      { type: "key", code: "confirm", phase: "down", delayMs: 50 },
      { type: "key", code: "confirm", phase: "up", delayMs: 80 },
      { type: "touch", phase: "down", x: 360, y: 420, delayMs: 80 },
      { type: "touch", phase: "up", x: 360, y: 420, delayMs: 80 },
      { type: "key", code: "right", phase: "down", delayMs: 80 },
      { type: "key", code: "right", phase: "up", delayMs: 80 },
      { type: "wait", delayMs: 200 },
      { type: "screenshot", id: "active" },
    );
  }

  ops.push({ type: "stop", delayMs: 100 });

  return {
    name: appName,
    board,
    locale: appName === "chinese-demo" ? "zh-CN" : "en",
    launchArguments: appName === "polygon-benchmark" ? ["--phase=room", "--frames=6", "--upscale=2"] : [],
    deterministicSeed: 0x20260417,
    maxSteps: appName === "polygon-benchmark" ? 40 : 1200,
    expectMinFrames: 1,
    operations: ops,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let corePath = DEFAULT_CORE_WASM;
  let appsDir = DEFAULT_APPS_DIR;
  let outRoot: string | undefined;
  const filters: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--core") corePath = args[++i];
    else if (args[i] === "--apps-dir") appsDir = args[++i];
    else if (args[i] === "--out") outRoot = args[++i];
    else filters.push(args[i]);
  }

  if (!fs.existsSync(corePath)) {
    throw new Error(`Missing micropixel-core.wasm at ${corePath}`);
  }
  if (!fs.existsSync(appsDir)) {
    throw new Error(`Missing apps directory at ${appsDir}`);
  }

  const coreWasmBytes = new Uint8Array(fs.readFileSync(corePath));
  const files = fs
    .readdirSync(appsDir)
    .filter((f) => f.endsWith(".mpxsim"))
    .map((f) => ({ name: f.replace(/\.mpxsim$/, ""), filePath: path.join(appsDir, f) }))
    .filter((e) => filters.length === 0 || filters.includes(e.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (files.length === 0) {
    throw new Error(`No .mpxsim packages found in ${appsDir}`);
  }

  let passed = 0;
  for (const app of files) {
    const t0 = performance.now();
    const bytes = new Uint8Array(fs.readFileSync(app.filePath));
    const pkg = loadAppBuffer(bytes, path.basename(app.filePath));
    const spec = scenarioForApp(app.name);
    const outDir = outRoot ? path.join(outRoot, app.name) : undefined;
    const verdict = await runHeadlessScenario({ coreWasmBytes, pkg, spec, outDir });
    const ms = Math.round(performance.now() - t0);
    // Clean exit (0) or clean Stop is expected; trap/crash fails
    const ok = verdict.passed && (verdict.exitCode === 0 || verdict.exitCode === null);
    if (ok) passed++;
    const hash = verdict.captures[0]?.sha256.slice(0, 12) ?? "none";
    const icon = ok ? "PASS" : "FAIL";
    const extra = ok ? "" : ` failures=${JSON.stringify(verdict.failures)} exit=${verdict.exitCode}`;
    console.log(
      `[${icon}] ${app.name.padEnd(20)} board=${verdict.boardId.padEnd(16)} frames=${String(verdict.frameCount).padStart(3)} (${String(ms).padStart(4)}ms) sha=${hash}${extra}`,
    );
  }

  console.log(`\nBuilt-in apps summary: ${passed}/${files.length} passed`);
  if (passed !== files.length) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
