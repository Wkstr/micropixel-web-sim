// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fnv1a32Bytes, parseAppBundleHeader } from "@micropixel/sim-core";
import { compileToHardwareBundle, inferAotTargetFromChip, resolvePackagerEndpoint } from "./device-deployer.js";
import { resolveWamrcAssetUrls } from "./wamrc-browser-compiler.js";

function buildSyntheticAppBundle(opts: {
  appId: string;
  title: string;
  version: string;
  targetMask: number;
  flags?: number;
}): Uint8Array {
  const aot = new Uint8Array([0x00, 0x61, 0x6f, 0x74, 0x01, 0x02, 0x03, 0x04]);
  const meta = new TextEncoder().encode(
    JSON.stringify({
      schema_version: 1,
      package_type: "app",
      display_name: { default: "en", values: { en: opts.title } },
      core_abi: 131072,
      version: opts.version,
    }),
  );
  const bundleSize = 65536;
  const buf = new Uint8Array(bundleSize);
  const dv = new DataView(buf.buffer);
  const appIdBytes = new TextEncoder().encode(opts.appId);

  // Header
  buf.set([0x4d, 0x50, 0x58, 0x42, 0x4e, 0x44, 0x4c, 0x00], 0);
  dv.setUint32(8, 1, true);
  dv.setUint32(12, 128, true);
  dv.setUint32(16, bundleSize, true);
  dv.setUint32(20, 128, true);
  buf.set(appIdBytes, 24);
  dv.setUint32(88, appIdBytes.byteLength, true);
  dv.setUint32(92, 2, true);
  dv.setUint32(96, 1, true);
  dv.setUint32(100, 0, true);
  dv.setUint32(104, 0, true);
  const headerHash = fnv1a32Bytes(buf.subarray(0, 128));
  dv.setUint32(104, headerHash, true);

  // Section 0: AOT at offset 256
  const aotOff = 256;
  buf.set(aot, aotOff);
  dv.setUint32(128 + 0, 1, true);
  dv.setUint32(128 + 4, 0, true);
  dv.setUint32(128 + 8, aotOff, true);
  dv.setUint32(128 + 12, aot.byteLength, true);
  dv.setUint32(128 + 16, fnv1a32Bytes(aot), true);
  dv.setUint32(128 + 20, 1, true);
  dv.setUint32(128 + 36, opts.flags ?? 1, true);
  dv.setUint32(128 + 40, opts.targetMask, true);

  // Section 1: Metadata at offset 320
  const metaOff = 320;
  buf.set(meta, metaOff);
  dv.setUint32(176 + 0, 3, true);
  dv.setUint32(176 + 4, 0, true);
  dv.setUint32(176 + 8, metaOff, true);
  dv.setUint32(176 + 12, meta.byteLength, true);
  dv.setUint32(176 + 16, fnv1a32Bytes(meta), true);
  dv.setUint32(176 + 20, 7, true);

  return buf;
}

describe("Device Deployer & MPXBNDL App Bundle Header", () => {
  it("infers AOT target from hardware chip and board fallbacks (including ESP32-S31 Mosaico)", () => {
    expect(inferAotTargetFromChip("ESP32-P4", "esp-box-3")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("ESP32-S31", "esp-mosaico")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("", "esp-mosaico")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("", "reterminal-d1001")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("", "metalio-claw4")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("", "m5stack-tab5")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("", "ksdiy-p4c5")).toBe("riscv32-ilp32f");
    expect(inferAotTargetFromChip("ESP32-S3", "reterminal-d1001")).toBe("xtensa");
    expect(inferAotTargetFromChip("", "sensecap-watcher")).toBe("xtensa");
  });

  it("defaults riscv32-ilp32f to lazy-loaded browser-wasm and preserves overrides", () => {
    const defaultRiscv = resolvePackagerEndpoint({
      target: "riscv32-ilp32f",
      hostname: "wkstr.github.io",
      pageHref: "https://wkstr.github.io/micropixel-web-sim/",
    });
    expect(defaultRiscv.mode).toBe("browser-wasm");
    expect(defaultRiscv.wamrcUrls?.wasmUrl).toBe(
      "https://wkstr.github.io/micropixel-web-sim/artifacts/wamrc/wamrc-riscv32.wasm",
    );
    expect(defaultRiscv.wamrcUrls?.jsUrl).toBe(
      "https://wkstr.github.io/micropixel-web-sim/artifacts/wamrc/wamrc-riscv32.mjs",
    );

    expect(
      resolvePackagerEndpoint({
        target: "riscv32-ilp32f",
        queryParam: "https://q.example.com/",
        savedUrl: "https://saved.example.com",
        hostname: "wkstr.github.io",
      }),
    ).toEqual({ mode: "cloud", baseUrl: "https://q.example.com" });

    expect(
      resolvePackagerEndpoint({
        target: "xtensa",
        envUrl: "https://cloud.example.com/",
        hostname: "wkstr.github.io",
      }),
    ).toEqual({ mode: "cloud", baseUrl: "https://cloud.example.com" });

    expect(resolvePackagerEndpoint({ target: "xtensa", hostname: "127.0.0.1" })).toEqual({
      mode: "local",
      baseUrl: "",
    });
    expect(resolvePackagerEndpoint({ target: "xtensa", hostname: "wkstr.github.io" })).toEqual({
      mode: "unconfigured",
      baseUrl: "",
    });
  });

  it("resolves CDN/Release wamrc URLs from directory or direct .wasm path", () => {
    expect(
      resolveWamrcAssetUrls({
        envUrl: "https://cdn.example.com/releases/v2.4.3/",
        pageHref: "https://wkstr.github.io/micropixel-web-sim/",
      }),
    ).toEqual({
      wasmUrl: "https://cdn.example.com/releases/v2.4.3/wamrc-riscv32.wasm",
      jsUrl: "https://cdn.example.com/releases/v2.4.3/wamrc-riscv32.mjs",
      sourceLabel: "https://cdn.example.com",
    });

    expect(
      resolveWamrcAssetUrls({
        queryParam: "https://cdn.example.com/custom/wamrc-riscv32.wasm",
        pageHref: "https://wkstr.github.io/micropixel-web-sim/",
      }),
    ).toEqual({
      wasmUrl: "https://cdn.example.com/custom/wamrc-riscv32.wasm",
      jsUrl: "https://cdn.example.com/custom/wamrc-riscv32.mjs",
      sourceLabel: "https://cdn.example.com",
    });
  });

  it("parses and verifies MPXBNDL app bundle header and rejects tampering", () => {
    const bundle = buildSyntheticAppBundle({
      appId: "micropixel.snake",
      title: "Juicy Snake",
      version: "0.1.1",
      targetMask: 1,
      flags: 1 | 8,
    });
    const parsed = parseAppBundleHeader(bundle);
    expect(parsed.appId).toBe("micropixel.snake");
    expect(parsed.title).toBe("Juicy Snake");
    expect(parsed.version).toBe("0.1.1");
    expect(parsed.target).toBe("riscv32-ilp32f");
    expect(parsed.pinnedMemory).toBe(true);
    expect(parsed.sharedMemory).toBe(false);

    const bad = bundle.slice();
    bad[260] ^= 0xff;
    expect(() => parseAppBundleHeader(bad)).toThrow(/hash mismatch/);
  });

  it("packages XIAO Pocket .ccapp directly into MPXBNDL(LUA_CCLP) without wamrc compilation", async () => {
    const ccappPath = path.resolve(import.meta.dirname, "../../../../artifacts/pocket-apps/hello-lua.ccapp");
    const rawBytes = new Uint8Array(fs.readFileSync(ccappPath));
    const result = await compileToHardwareBundle({
      rawBytes,
      appId: "seeed.xiao_pocket.hello_lua",
      title: "Pocket Counter",
      version: "0.1.0",
      target: "riscv32-ilp32f",
      endpoint: { mode: "unconfigured", baseUrl: "" },
    });
    expect(result.parsed.runtime).toBe("pocket_lua");
    expect(result.parsed.luaCclpSizeBytes).toBeGreaterThan(1000);
    expect(result.bundleBytes.byteLength % 65536).toBe(0);
    expect(result.sha256).toHaveLength(64);
  });
});
