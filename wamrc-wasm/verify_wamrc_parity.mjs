#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Verifies that Emscripten-built wamrc-riscv32.wasm produces valid (and ideally byte-identical)
// MicroPixel AOT v6 output compared to native wamrc 2.4.3.

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractSimPackageForAot } from "../packages/sim-core/dist/index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const WAMRC_DIR = path.join(REPO_ROOT, "artifacts", "wamrc");
const NATIVE_WAMRC =
  process.env.WAMRC ||
  path.resolve(
    REPO_ROOT,
    "../micropixel/firmware/espressif/components/wasm-micro-runtime/wamr-compiler/build/wamrc",
  );

const RISCV32_FLAGS = [
  "--target=riscv32",
  "--target-abi=ilp32f",
  "--cpu=generic-rv32",
  "--cpu-features=+m,+a,+f,+c,+zicsr,+zifencei",
  "--bounds-checks=1",
  "--enable-memory-profiling",
  "--disable-ref-types",
  "--disable-simd",
  "--opt-level=3",
  "--size-level=3",
  "--call-stack-features=ip,func-idx",
  "--enable-dump-call-stack",
];

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function compileWithWasm(createWamrcModule, wasmModule, guestWasmBytes) {
  const logs = [];
  const t0 = performance.now();
  const mod = await createWamrcModule({
    noInitialRun: true,
    print: (line) => logs.push(line),
    printErr: (line) => logs.push(line),
    instantiateWasm(imports, successCb) {
      WebAssembly.instantiate(wasmModule, imports).then((inst) => successCb(inst, wasmModule));
      return {};
    },
  });
  if (!mod.FS.analyzePath("/tmp").exists) mod.FS.mkdir("/tmp");
  mod.FS.writeFile("/tmp/in.wasm", guestWasmBytes);
  const rc = mod.callMain([...RISCV32_FLAGS, "-o", "/tmp/out.aot", "/tmp/in.wasm"]);
  if (rc !== 0) {
    throw new Error(`wamrc-riscv32.wasm failed (rc=${rc}):\n${logs.join("\n")}`);
  }
  const aotBytes = new Uint8Array(mod.FS.readFile("/tmp/out.aot"));
  return { aotBytes, ms: Math.round(performance.now() - t0) };
}

function compileWithNative(guestWasmBytes) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpx-wamrc-parity-"));
  try {
    const inFile = path.join(tmpDir, "in.wasm");
    const outFile = path.join(tmpDir, "out.aot");
    fs.writeFileSync(inFile, guestWasmBytes);
    const t0 = performance.now();
    execFileSync(NATIVE_WAMRC, [...RISCV32_FLAGS, "-o", outFile, inFile], { stdio: "pipe" });
    return { aotBytes: new Uint8Array(fs.readFileSync(outFile)), ms: Math.round(performance.now() - t0) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const mjsPath = path.join(WAMRC_DIR, "wamrc-riscv32.mjs");
  const wasmPath = path.join(WAMRC_DIR, "wamrc-riscv32.wasm");
  if (!fs.existsSync(mjsPath) || !fs.existsSync(wasmPath)) {
    throw new Error(`Missing ${mjsPath} or ${wasmPath}`);
  }

  const wasmBytes = fs.readFileSync(wasmPath);
  console.log(
    `Loaded wamrc-riscv32.wasm: ${(wasmBytes.byteLength / (1024 * 1024)).toFixed(2)} MiB (sha256=${sha256(wasmBytes).slice(0, 12)})`,
  );

  const imported = await import(pathToFileURL(mjsPath).href);
  const createWamrcModule = imported.default ?? imported.createWamrcModule;
  const wasmModule = await WebAssembly.compile(wasmBytes);

  const hasNative = fs.existsSync(NATIVE_WAMRC);
  console.log(`Native wamrc available: ${hasNative ? NATIVE_WAMRC : "no (skipping native comparison)"}`);

  const appNames = process.argv.slice(2);
  const targets = appNames.length > 0 ? appNames : ["snake", "blocks", "tomb-explorer"];

  for (const name of targets) {
    const mpxsimPath = path.join(REPO_ROOT, "artifacts", "apps", `${name}.mpxsim`);
    const extracted = extractSimPackageForAot(new Uint8Array(fs.readFileSync(mpxsimPath)));
    const guestWasm = extracted.wasmBytes;

    const wasmRes = await compileWithWasm(createWamrcModule, wasmModule, guestWasm);
    // WAMR AOT magic: \0aot (00 61 6f 74), version 6 (06 00 00 00)
    const magic = Buffer.from(wasmRes.aotBytes.slice(0, 4)).toString("hex");
    const aotVer = new DataView(wasmRes.aotBytes.buffer, wasmRes.aotBytes.byteOffset, 8).getUint32(4, true);
    if (magic !== "00616f74" || aotVer !== 6) {
      throw new Error(`${name}: invalid AOT header magic=${magic} ver=${aotVer}`);
    }

    if (hasNative) {
      const nativeRes = compileWithNative(guestWasm);
      const exactMatch = Buffer.from(wasmRes.aotBytes).equals(Buffer.from(nativeRes.aotBytes));
      console.log(
        `[OK] ${name}: wasm=${wasmRes.aotBytes.byteLength}B (${wasmRes.ms}ms) | native=${nativeRes.aotBytes.byteLength}B (${nativeRes.ms}ms) | byte-identical=${exactMatch} | sha256=${sha256(wasmRes.aotBytes).slice(0, 12)}`,
      );
      if (!exactMatch) {
        console.warn(`  Note: non-identical bytes (native sha256=${sha256(nativeRes.aotBytes).slice(0, 12)})`);
      }
    } else {
      console.log(
        `[OK] ${name}: wasm=${wasmRes.aotBytes.byteLength}B (${wasmRes.ms}ms) | AOT v${aotVer} | sha256=${sha256(wasmRes.aotBytes).slice(0, 12)}`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
