// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAppBundleBytes,
  extractSimPackageForAot,
  isMpxBundle,
  parseAppBundleHeader,
  sanitizeBundleAppId,
  wasmUsesSharedMemory,
} from "../index.js";

const repoRoot = path.resolve(__dirname, "../../../..");

describe("bundle-packager", () => {
  it("sanitizes app IDs identically to Python packager", () => {
    expect(sanitizeBundleAppId("snake")).toBe("local.snake");
    expect(sanitizeBundleAppId("com.MicroPixel.Snake!")).toBe("com.micropixel.snake_");
    expect(sanitizeBundleAppId("123-demo")).toBe("local.demo");
    expect(sanitizeBundleAppId("   ")).toBe("local.sim.app");
  });

  it("extracts built-in .mpxsim and builds a valid MPXBNDL header", () => {
    const mpxsimPath = path.join(repoRoot, "artifacts/apps/snake.mpxsim");
    const raw = new Uint8Array(fs.readFileSync(mpxsimPath));
    const extracted = extractSimPackageForAot(raw);
    expect(extracted.wasmBytes.slice(0, 4)).toEqual(new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
    expect(extracted.appId).toContain("snake");

    const fakeAot = new Uint8Array([0x00, 0x61, 0x6f, 0x74, 0x06, 0x00, 0x00, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const built = buildAppBundleBytes({
      aotBytes: fakeAot,
      target: "riscv32-ilp32f",
      appId: extracted.appId,
      title: extracted.title,
      version: extracted.version,
      assets: extracted.assets,
      launchAssetName: extracted.launchAssetName,
      pinnedMemory: extracted.pinnedMemory,
      sharedMemory: extracted.sharedMemory,
    });

    expect(isMpxBundle(built.bundleBytes)).toBe(true);
    expect(built.bundleBytes.byteLength % 65536).toBe(0);

    const parsed = parseAppBundleHeader(built.bundleBytes);
    expect(parsed.appId).toBe(built.appId);
    expect(parsed.target).toBe("riscv32-ilp32f");
    expect(parsed.version).toBe(built.version);
  });

  it("matches server/bundle_packager.py byte-for-byte on snake.mpxsim", () => {
    const mpxsimPath = path.join(repoRoot, "artifacts/apps/snake.mpxsim");
    const raw = new Uint8Array(fs.readFileSync(mpxsimPath));
    const extracted = extractSimPackageForAot(raw);
    const fakeAot = new Uint8Array([0x00, 0x61, 0x6f, 0x74, 0x06, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5, 6, 7, 8]);

    const tsBuilt = buildAppBundleBytes({
      aotBytes: fakeAot,
      target: "riscv32-ilp32f",
      appId: extracted.appId,
      title: extracted.title,
      version: extracted.version,
      assets: extracted.assets,
      launchAssetName: extracted.launchAssetName,
      pinnedMemory: extracted.pinnedMemory,
      sharedMemory: extracted.sharedMemory,
    });

    const pyScript = `
import base64, json, sys, zipfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(repoRoot, "server"))})
import bundle_packager as bp

raw = Path(${JSON.stringify(mpxsimPath)}).read_bytes()
with zipfile.ZipFile(bp.io.BytesIO(raw), "r") as zf:
    manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
    names = set(zf.namelist())
    assets = []
    for item in manifest.get("assets") or []:
        p = str(item.get("path") or "")
        if not p or p not in names:
            continue
        name = str(item.get("name") or Path(p).stem)
        fmt = str(item.get("format") or Path(p).suffix.lstrip(".")).lower()
        aid = int(item.get("id") or bp.fnv1a32(name.encode("utf-8")))
        assets.append(bp.BundleAsset(name=name, section_id=aid, format_name=fmt, data=zf.read(p), width=int(item.get("width") or 0), height=int(item.get("height") or 0)))
    wasm_raw = zf.read(str(manifest.get("wasm") or "app.wasm"))

res = bp.build_app_bundle_bytes(
    aot_bytes=bytes([0x00, 0x61, 0x6f, 0x74, 0x06, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5, 6, 7, 8]),
    target="riscv32-ilp32f",
    app_id=str(manifest.get("app_id")),
    title=manifest.get("title"),
    version=str(manifest.get("version")),
    assets=assets,
    launch_asset_name=manifest.get("launch_asset") or None,
    pinned_memory=bool(manifest.get("pinned_memory", False)),
    shared_memory=bp.wasm_uses_shared_memory(wasm_raw),
)
sys.stdout.write(base64.b64encode(res.bundle_bytes).decode("ascii"))
`;
    const pyB64 = execFileSync("python3", ["-c", pyScript], { encoding: "utf-8" });
    const pyBytes = new Uint8Array(Buffer.from(pyB64, "base64"));

    expect(tsBuilt.bundleBytes.byteLength).toBe(pyBytes.byteLength);
    expect(Buffer.from(tsBuilt.bundleBytes).equals(Buffer.from(pyBytes))).toBe(true);
  });

  it("detects shared memory in WASM memory section", () => {
    // Minimal wasm module with memory section: 1 memory, flags=0x03 (max + shared), min=1, max=2
    const sharedWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x05, 0x04, 0x01, 0x03, 0x01, 0x02,
    ]);
    expect(wasmUsesSharedMemory(sharedWasm)).toBe(true);

    const normalWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x05, 0x03, 0x01, 0x00, 0x01,
    ]);
    expect(wasmUsesSharedMemory(normalWasm)).toBe(false);
  });
});
