// SPDX-License-Identifier: Apache-2.0
// Seamless in-browser (wamrc-riscv32.wasm) & cloud/local AOT packaging client
// for one-click deployment from the public Web Simulator directly to USB MicroPixel hardware.

import {
  buildAppBundleBytes,
  buildPocketLuaMpxBundle,
  extractSimPackageForAot,
  isCcappArchive,
  isCclpPayload,
  isMpxBundle,
  parseAppBundleHeader,
  parseCcappArchive,
  type ParsedAppBundleHeader,
} from "@micropixel/sim-core";
import {
  compileRiscv32InBrowser,
  inspectWamrcCacheStatus,
  resolveWamrcAssetUrls,
  type WamrcAssetUrls,
  type WamrcCacheStatus,
  type WamrcCompileProgress,
} from "./wamrc-browser-compiler.js";

export type HardwareAotTarget = "riscv32-ilp32f" | "xtensa";

export interface PackagerHealthInfo {
  reachable: boolean;
  endpointUrl: string;
  targets: HardwareAotTarget[];
  detail: string;
  browserWasm?: WamrcCacheStatus;
}

export interface CompiledHardwareBundle {
  appId: string;
  title: string;
  version: string;
  target: HardwareAotTarget;
  sha256: string;
  bundleBytes: Uint8Array;
  parsed: ParsedAppBundleHeader;
  compiledInBrowser?: boolean;
  fromWamrcCache?: boolean;
  compileMs?: number;
}

export type PackagerEndpoint = {
  mode: "browser-wasm" | "cloud" | "local" | "unconfigured";
  baseUrl: string;
  wamrcUrls?: WamrcAssetUrls;
};

const XTENSA_S3_BOARDS = new Set([
  "esp-box-3",
  "szpi-esp32s3",
  "m5stack-cores3",
  "sensecap-watcher",
]);

/** Infer AOT target from Web Serial DEVICE_STATUS chip string or current board ID. */
export function inferAotTargetFromChip(chip?: string | null, boardId?: string | null): HardwareAotTarget {
  const c = (chip ?? "").toLowerCase();
  // Check RISC-V chips (including ESP32-S31 on Mosaico) BEFORE checking generic "s3"!
  if (
    c.includes("p4") ||
    c.includes("s31") ||
    c.includes("c5") ||
    c.includes("c6") ||
    c.includes("riscv") ||
    c.includes("rv32")
  ) {
    return "riscv32-ilp32f";
  }
  if (c.includes("s3") || c.includes("xtensa")) return "xtensa";
  if (boardId && XTENSA_S3_BOARDS.has(boardId)) return "xtensa";
  return "riscv32-ilp32f";
}

export function normalizePackagerBaseUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  return "";
}

/**
 * Resolve the active packager endpoint for the selected architecture:
 * - For riscv32-ilp32f (ESP32-P4 / ESP32-S31 — D1001, Claw4, Tab5, P4C5, Mosaico):
 *   1) Explicit URL query param (?packagerUrl=...) or user-saved cloud URL
 *   2) Built-in lazy-loaded in-browser wamrc-riscv32.wasm (zero server required!)
 * - For xtensa (ESP32-S3 — Watcher, BOX-3, CoreS3, SZPI):
 *   1) Explicit ?packagerUrl / saved URL / build-time VITE_PACKAGER_URL
 *   2) Localhost sim_bridge.py fallback ("local")
 *   3) Otherwise "unconfigured"
 */
export function resolvePackagerEndpoint(opts: {
  target?: HardwareAotTarget;
  queryParam?: string | null;
  savedUrl?: string | null;
  envUrl?: string | null;
  wamrcQueryParam?: string | null;
  wamrcEnvUrl?: string | null;
  pageHref?: string;
  hostname?: string;
}): PackagerEndpoint {
  const target = opts.target ?? "riscv32-ilp32f";
  const fromQuery = normalizePackagerBaseUrl(opts.queryParam);
  if (fromQuery) return { mode: "cloud", baseUrl: fromQuery };

  const fromSaved = normalizePackagerBaseUrl(opts.savedUrl);
  if (fromSaved) return { mode: "cloud", baseUrl: fromSaved };

  if (target === "riscv32-ilp32f") {
    const wamrcUrls = resolveWamrcAssetUrls({
      queryParam: opts.wamrcQueryParam,
      envUrl: opts.wamrcEnvUrl,
      pageHref: opts.pageHref,
    });
    return { mode: "browser-wasm", baseUrl: "", wamrcUrls };
  }

  const fromEnv = normalizePackagerBaseUrl(opts.envUrl);
  if (fromEnv) return { mode: "cloud", baseUrl: fromEnv };

  const host = (opts.hostname ?? "").toLowerCase();
  if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") {
    return { mode: "local", baseUrl: "" };
  }
  return { mode: "unconfigured", baseUrl: "" };
}

/**
 * Check packager availability.
 * For browser-wasm mode, strictly inspects local Cache Storage ONLY — zero network requests!
 */
export async function checkPackagerHealth(endpoint: PackagerEndpoint): Promise<PackagerHealthInfo> {
  if (endpoint.mode === "browser-wasm") {
    const urls = endpoint.wamrcUrls ?? resolveWamrcAssetUrls();
    const cacheStatus = await inspectWamrcCacheStatus(urls);
    const mib = cacheStatus.cachedBytes > 0 ? (cacheStatus.cachedBytes / (1024 * 1024)).toFixed(1) : "";
    return {
      reachable: true,
      endpointUrl: "browser (wamrc-riscv32.wasm)",
      targets: ["riscv32-ilp32f"],
      detail: cacheStatus.cached
        ? `cached (${mib} MiB, offline ready)`
        : "lazy-loaded on first compile",
      browserWasm: cacheStatus,
    };
  }

  if (endpoint.mode === "unconfigured") {
    return {
      reachable: false,
      endpointUrl: "",
      targets: [],
      detail: "Xtensa (ESP32-S3) requires an external/local packager URL or pre-built .bundle.bin",
    };
  }
  const healthUrl =
    endpoint.mode === "local" ? "/api/sim/packager-health" : `${endpoint.baseUrl}/api/v1/health`;
  try {
    const resp = await fetch(healthUrl, { mode: "cors" });
    if (!resp.ok) {
      return {
        reachable: false,
        endpointUrl: healthUrl,
        targets: [],
        detail: `HTTP ${resp.status}`,
      };
    }
    const data = (await resp.json()) as {
      ok?: boolean;
      targets?: string[];
      error?: string;
    };
    const targets = (data.targets ?? []).filter(
      (t): t is HardwareAotTarget => t === "riscv32-ilp32f" || t === "xtensa",
    );
    return {
      reachable: Boolean(data.ok),
      endpointUrl: endpoint.mode === "local" ? "localhost (sim_bridge)" : endpoint.baseUrl,
      targets,
      detail: targets.length > 0 ? targets.join(", ") : "wamrc not found on packager host",
    };
  } catch (err) {
    return {
      reachable: false,
      endpointUrl: healthUrl,
      targets: [],
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function compileToHardwareBundle(opts: {
  rawBytes: Uint8Array;
  appId: string;
  title: string;
  version: string;
  target: HardwareAotTarget;
  endpoint: PackagerEndpoint;
  onWamrcProgress?: (progress: WamrcCompileProgress) => void;
}): Promise<CompiledHardwareBundle> {
  // Fast path: if input is already a compiled MPXBNDL app bundle for the target chip
  if (isMpxBundle(opts.rawBytes)) {
    const parsed = parseAppBundleHeader(opts.rawBytes);
    if (parsed.target !== "unknown" && parsed.target !== opts.target) {
      throw new Error(`Bundle target mismatch: package is ${parsed.target}, connected device requires ${opts.target}`);
    }
    const sha256 = await sha256Hex(opts.rawBytes);
    return {
      appId: parsed.appId,
      title: parsed.title,
      version: parsed.version,
      target: opts.target,
      sha256,
      bundleBytes: opts.rawBytes,
      parsed,
    };
  }

  // Zero-compile fast path: XIAO Pocket Lua (.ccapp or raw CCLP) -> MPXBNDL(KIND_LUA_CCLP)
  if (isCcappArchive(opts.rawBytes) || isCclpPayload(opts.rawBytes)) {
    const t0 = performance.now();
    const parsedApp = isCcappArchive(opts.rawBytes)
      ? parseCcappArchive(opts.rawBytes, `${opts.appId}.ccapp`)
      : null;
    const built = buildPocketLuaMpxBundle({
      cclpBytes: parsedApp ? parsedApp.cclpBytes : opts.rawBytes,
      appId: parsedApp?.appId || opts.appId,
      title: parsedApp?.title || opts.title,
      version: parsedApp?.version || opts.version,
      surface: parsedApp?.surface ?? "square",
    });
    const parsed = parseAppBundleHeader(built.bundleBytes);
    const sha256 = await sha256Hex(built.bundleBytes);
    return {
      appId: built.appId,
      title: built.title,
      version: built.version,
      target: opts.target,
      sha256,
      bundleBytes: built.bundleBytes,
      parsed,
      compiledInBrowser: true,
      fromWamrcCache: true,
      compileMs: Math.max(1, Math.round(performance.now() - t0)),
    };
  }

  // Zero-server in-browser compilation path for RISC-V boards (D1001 / Claw4 / Tab5 / P4C5 / Mosaico)
  if (opts.endpoint.mode === "browser-wasm") {
    if (opts.target !== "riscv32-ilp32f") {
      throw new Error(
        "In-browser wamrc-riscv32.wasm only compiles RISC-V (ESP32-P4 / ESP32-S31) targets. For ESP32-S3 (xtensa), configure a cloud/local packager URL or drop a pre-built .bundle.bin.",
      );
    }
    const extracted = extractSimPackageForAot(opts.rawBytes, {
      appId: opts.appId,
      title: opts.title,
      version: opts.version,
    });
    const urls = opts.endpoint.wamrcUrls ?? resolveWamrcAssetUrls();
    const compiledAot = await compileRiscv32InBrowser({
      wasmBytes: extracted.wasmBytes,
      sharedMemory: extracted.sharedMemory,
      urls,
      onProgress: opts.onWamrcProgress,
    });
    const built = buildAppBundleBytes({
      aotBytes: compiledAot.aotBytes,
      target: "riscv32-ilp32f",
      appId: extracted.appId,
      title: extracted.title,
      version: extracted.version,
      assets: extracted.assets,
      launchAssetName: extracted.launchAssetName,
      pinnedMemory: extracted.pinnedMemory,
      sharedMemory: extracted.sharedMemory,
    });
    const parsed = parseAppBundleHeader(built.bundleBytes);
    const sha256 = await sha256Hex(built.bundleBytes);
    return {
      appId: parsed.appId,
      title: parsed.title,
      version: parsed.version,
      target: "riscv32-ilp32f",
      sha256,
      bundleBytes: built.bundleBytes,
      parsed,
      compiledInBrowser: true,
      fromWamrcCache: compiledAot.fromCache,
      compileMs: compiledAot.compileMs,
    };
  }

  if (opts.endpoint.mode === "unconfigured") {
    throw new Error(
      "External packager URL is not configured for xtensa (ESP32-S3). Enter a packager URL in Deploy Settings or use a pre-built .bundle.bin.",
    );
  }

  const params = new URLSearchParams({
    target: opts.target,
    appId: opts.appId,
    title: opts.title,
    version: opts.version,
  });
  const url =
    opts.endpoint.mode === "local"
      ? `/api/sim/package-bundle?${params.toString()}`
      : `${opts.endpoint.baseUrl}/api/v1/package?${params.toString()}`;

  const resp = await fetch(url, {
    method: "POST",
    mode: "cors",
    headers: {
      "Content-Type": "application/octet-stream",
    },
    body: opts.rawBytes as BodyInit,
  });

  if (!resp.ok) {
    let errText = `HTTP ${resp.status}`;
    try {
      const json = (await resp.json()) as { error?: string };
      if (json.error) errText = json.error;
    } catch {
      // keep status text
    }
    throw new Error(`Packager failed: ${errText}`);
  }

  const bundleBytes = new Uint8Array(await resp.arrayBuffer());
  const parsed = parseAppBundleHeader(bundleBytes);
  const sha256 = await sha256Hex(bundleBytes);

  return {
    appId: parsed.appId,
    title: parsed.title,
    version: parsed.version,
    target: parsed.target === "xtensa" ? "xtensa" : "riscv32-ilp32f",
    sha256,
    bundleBytes,
    parsed,
  };
}
