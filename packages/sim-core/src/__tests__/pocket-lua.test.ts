// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FORMAT_LUA_CCLP,
  KIND_APP_METADATA,
  KIND_LUA_CCLP,
  PocketLuaHost,
  buildPocketLuaMpxBundle,
  getBoardProfile,
  isCcappArchive,
  isCclpPayload,
  packPocketLuaToCcapp,
  parseCcappArchive,
} from "../index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const WASM_PATH = path.join(REPO_ROOT, "artifacts/pocket-lua.wasm");
const SDK_JSON_PATH = path.join(REPO_ROOT, "artifacts/pocket-codecraft-sdk.json");
const POCKET_EXAMPLES_DIR = path.resolve(REPO_ROOT, "../Seeed-XIAO-Pocket-Firmware/tools/codecraft/examples");

function loadExampleAsCcapp(name: string): Uint8Array {
  const dir = path.join(POCKET_EXAMPLES_DIR, name);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "app.json"), "utf-8"));
  const baseSdk = JSON.parse(fs.readFileSync(SDK_JSON_PATH, "utf-8")) as Record<string, string>;
  const luaDir = path.join(dir, "lua");
  const appLuaFiles: Record<string, string> = {};
  for (const file of fs.readdirSync(luaDir)) {
    if (file.endsWith(".lua")) {
      appLuaFiles[`lua/${file}`] = fs.readFileSync(path.join(luaDir, file), "utf-8");
    }
  }
  const assetsDir = path.join(dir, "assets");
  const assets: Record<string, Uint8Array> = {};
  if (fs.existsSync(assetsDir)) {
    for (const file of fs.readdirSync(assetsDir)) {
      assets[file] = new Uint8Array(fs.readFileSync(path.join(assetsDir, file)));
    }
  }
  return packPocketLuaToCcapp({
    manifest,
    appLuaFiles,
    baseSdkModules: baseSdk,
    assets: Object.keys(assets).length > 0 ? assets : undefined,
  }).ccappBytes;
}

function collectTexts(node: { text?: string; gaugeLabel?: string; commands?: Array<{ text?: string }>; children: any[] }): string[] {
  const out: string[] = [];
  if (node.text) out.push(node.text);
  if (node.gaugeLabel) out.push(node.gaugeLabel);
  for (const cmd of node.commands ?? []) {
    if (cmd.text) out.push(cmd.text);
  }
  for (const child of node.children) {
    out.push(...collectTexts(child));
  }
  return out;
}

describe("Pocket Lua zero-compile runtime (sim-core)", () => {
  const wasmBytes = new Uint8Array(fs.readFileSync(WASM_PATH));

  it("exposes xiao-pocket 480x480 board profile", () => {
    const profile = getBoardProfile("xiao-pocket");
    expect(profile.mcu).toBe("ESP32-S31");
    expect(profile.display?.width).toBe(480);
    expect(profile.display?.height).toBe(480);
  });

  it("packs and runs hello-lua on D1001 (800x1280 compat480) with touch input", () => {
    const ccappBytes = loadExampleAsCcapp("hello-lua");
    expect(isCcappArchive(ccappBytes)).toBe(true);
    const app = parseCcappArchive(ccappBytes, "hello-lua.ccapp");
    expect(isCclpPayload(app.cclpBytes)).toBe(true);

    const logs: string[] = [];
    const host = new PocketLuaHost(wasmBytes, {
      boardId: "reterminal-d1001",
      physicalWidth: 800,
      physicalHeight: 1280,
      viewportMode: "auto",
      callbacks: { onLog: (_lvl, msg) => logs.push(msg) },
    });

    host.loadApp(app);
    expect(host.isRunning).toBe(true);
    expect(host.viewport.compatCentered).toBe(true);
    expect(host.viewport.logicalWidth).toBe(480);
    expect(host.viewport.drawWidth).toBe(800);
    expect(host.viewport.offsetY).toBe(240);
    expect(logs).toContain("hello-lua started");

    const beforeTexts = collectTexts(host.lastRenderedTree!);
    expect(beforeTexts.some((t) => t.includes("Taps: 0"))).toBe(true);

    // Tap inside the centered 800x800 viewport on D1001
    host.sendTap(400, 640);
    const afterTexts = collectTexts(host.lastRenderedTree!);
    expect(afterTexts.some((t) => t.includes("Taps: 1"))).toBe(true);

    // Verify framebuffer actually drew non-background pixels
    let nonDark = 0;
    for (let i = 0; i < host.framebuffer.length; i += 4) {
      if (host.framebuffer[i] > 40 || host.framebuffer[i + 1] > 40 || host.framebuffer[i + 2] > 40) nonDark++;
    }
    expect(nonDark).toBeGreaterThan(2000);
    host.unload();
  });

  it("runs snake-touch with timers and swipes on D1001", () => {
    const app = parseCcappArchive(loadExampleAsCcapp("snake-touch"), "snake-touch.ccapp");
    const host = new PocketLuaHost(wasmBytes, {
      boardId: "reterminal-d1001",
      physicalWidth: 800,
      physicalHeight: 1280,
    });
    host.loadApp(app);
    expect(host.framesRendered).toBeGreaterThanOrEqual(1);
    const initialFrames = host.framesRendered;
    host.step(160);
    host.sendSwipe("down");
    host.step(160);
    expect(host.framesRendered).toBeGreaterThan(initialFrames);
    expect(host.isRunning).toBe(true);
    expect(host.error).toBe("");
    host.unload();
  });

  it("runs imu-indicator and delivers live IMU readings from simulator", () => {
    const app = parseCcappArchive(loadExampleAsCcapp("imu-indicator"), "imu-indicator.ccapp");
    const host = new PocketLuaHost(wasmBytes, {
      boardId: "reterminal-d1001",
      physicalWidth: 800,
      physicalHeight: 1280,
      callbacks: {
        getImu: () => ({ axG: 0.25, ayG: -0.5, azG: 0.85, gxDps: 1.2, gyDps: -0.4, gzDps: 0.1 }),
      },
    });
    host.loadApp(app);
    host.step(50);
    const texts = collectTexts(host.lastRenderedTree!);
    expect(texts).toContain("Live sample");
    expect(texts.some((t) => t.includes("Accel X: 0.25 g"))).toBe(true);
    host.unload();
  });

  it("packs zero-compile MPXBNDL with KIND_LUA_CCLP section for D1001 Web Serial deploy", () => {
    const app = parseCcappArchive(loadExampleAsCcapp("hello-lua"), "hello-lua.ccapp");
    const built = buildPocketLuaMpxBundle({
      cclpBytes: app.cclpBytes,
      appId: app.appId,
      title: app.title,
      version: app.version,
      surface: app.surface,
    });
    expect(built.bundleBytes.byteLength % 65536).toBe(0);
    const dv = new DataView(built.bundleBytes.buffer);
    expect(new TextDecoder().decode(built.bundleBytes.subarray(0, 7))).toBe("MPXBNDL");
    expect(dv.getUint32(92, true)).toBe(2); // 2 sections: LUA_CCLP + APP_METADATA
    expect(dv.getUint32(128, true)).toBe(KIND_LUA_CCLP);
    expect(dv.getUint32(128 + 20, true)).toBe(FORMAT_LUA_CCLP);
    expect(dv.getUint32(128 + 48, true)).toBe(KIND_APP_METADATA);
  });
});
