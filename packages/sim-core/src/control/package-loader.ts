// SPDX-License-Identifier: Apache-2.0
// Loads Guest apps from:
// 1) Raw .wasm binary
// 2) .mpxsim ZIP simulator package (manifest.json + app.wasm + assets/)
// 3) Pre-resolved directory asset map (used by local `micropixel sim` & Node headless CI)

import { unzipSync } from "fflate";

export const MAX_SIM_PACKAGE_BYTES = 8 * 1024 * 1024; // 8 MiB (matches firmware Bundle v1 ceiling)

export type AssetFormat =
  | "png"
  | "jpeg"
  | "raw_bgr888"
  | "raw_bgra8888"
  | "raw_rgb565"
  | "ogg_opus"
  | "lvgl_cbin_v1"
  | "static_ttf"
  | "unknown";

export interface AppAssetEntry {
  id: number;
  name: string;
  format: AssetFormat;
  bytes: Uint8Array;
  width?: number;
  height?: number;
}

export interface LoadedAppPackage {
  appId: string;
  title: string;
  version: string;
  pinnedMemory: boolean;
  wasmBytes: Uint8Array;
  assets: Map<number, AppAssetEntry>;
  sourceLabel: string;
  launchAsset?: string;
}

/** Exact FNV-1a 32-bit hash matching tools/build_app_bundle.py:fnv1a32. */
export function fnv1a32(name: string): number {
  const data = new TextEncoder().encode(name);
  let value = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    value ^= data[i];
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value >>> 0;
}

export function normalizeAssetFormat(raw?: string): AssetFormat {
  switch ((raw ?? "").toLowerCase()) {
    case "png":
      return "png";
    case "jpeg":
    case "jpg":
      return "jpeg";
    case "bgr888":
    case "raw_bgr888":
      return "raw_bgr888";
    case "bgra8888":
    case "raw_bgra8888":
      return "raw_bgra8888";
    case "rgb565":
    case "raw_rgb565":
      return "raw_rgb565";
    case "ogg_opus":
    case "opus":
    case "ogg":
      return "ogg_opus";
    case "cbin":
    case "lvgl_cbin_v1":
    case "font_cbin":
      return "lvgl_cbin_v1";
    case "ttf":
    case "static_ttf":
      return "static_ttf";
    default:
      return "unknown";
  }
}

export function loadSingleWasm(wasmBytes: Uint8Array, fileName = "app.wasm"): LoadedAppPackage {
  if (wasmBytes.byteLength > MAX_SIM_PACKAGE_BYTES) {
    throw new Error(`WASM file exceeds ${MAX_SIM_PACKAGE_BYTES} byte limit`);
  }
  const stem = fileName.replace(/\.wasm$/i, "") || "local.app";
  return {
    appId: `local.${stem}`,
    title: stem,
    version: "0.0.0-local",
    pinnedMemory: false,
    wasmBytes,
    assets: new Map(),
    sourceLabel: fileName,
  };
}

interface MpxSimManifest {
  schema_version?: number;
  app_id?: string;
  version?: string;
  title?: string | { default?: string; values?: Record<string, string> };
  pinned_memory?: boolean;
  launch_asset?: string;
  wasm?: string;
  assets?: Array<{
    id?: number;
    name: string;
    format?: string;
    path: string;
    width?: number;
    height?: number;
  }>;
}

function resolveTitle(raw: MpxSimManifest["title"], fallback: string): string {
  if (!raw) return fallback;
  if (typeof raw === "string") return raw;
  const def = raw.default ?? "en";
  return raw.values?.[def] ?? Object.values(raw.values ?? {})[0] ?? fallback;
}

export function loadMpxSimArchive(zipBytes: Uint8Array, fileName = "app.mpxsim"): LoadedAppPackage {
  if (zipBytes.byteLength > MAX_SIM_PACKAGE_BYTES) {
    throw new Error(`Archive ${fileName} exceeds ${MAX_SIM_PACKAGE_BYTES} byte limit`);
  }
  const entries = unzipSync(zipBytes);
  const manifestEntry = entries["manifest.json"] ?? entries["app.json"];
  const wasmEntry = entries["app.wasm"] ?? Object.entries(entries).find(([k]) => k.endsWith(".wasm"))?.[1];
  if (!wasmEntry) {
    throw new Error(`Archive ${fileName} does not contain an app.wasm entry`);
  }

  let manifest: MpxSimManifest = {};
  if (manifestEntry) {
    manifest = JSON.parse(new TextDecoder().decode(manifestEntry)) as MpxSimManifest;
  }

  const assets = new Map<number, AppAssetEntry>();
  for (const item of manifest.assets ?? []) {
    const cleanPath = item.path.replace(/^\/+/, "");
    const raw = entries[cleanPath] ?? entries[`assets/${cleanPath}`];
    if (!raw) continue;
    const id = item.id !== undefined ? item.id >>> 0 : fnv1a32(item.name);
    assets.set(id, {
      id,
      name: item.name,
      format: normalizeAssetFormat(item.format),
      bytes: raw,
      width: item.width,
      height: item.height,
    });
  }

  const appId = manifest.app_id ?? `sim.${fileName.replace(/\.(mpxsim|zip)$/i, "")}`;
  return {
    appId,
    title: resolveTitle(manifest.title, appId),
    version: manifest.version ?? "0.0.0",
    pinnedMemory: Boolean(manifest.pinned_memory),
    wasmBytes: wasmEntry,
    assets,
    sourceLabel: fileName,
    launchAsset: manifest.launch_asset,
  };
}

function isCoverImageFormat(format: AssetFormat): boolean {
  return format === "png" || format === "jpeg";
}

/** Finds the built-in launch/cover PNG or JPEG asset inside a parsed LoadedAppPackage. */
export function findPackageCoverAsset(pkg: LoadedAppPackage): AppAssetEntry | null {
  const preferredName = pkg.launchAsset || "launch";
  const byId = pkg.assets.get(fnv1a32(preferredName));
  if (byId && isCoverImageFormat(byId.format) && byId.bytes.byteLength > 0) {
    return byId;
  }
  for (const entry of pkg.assets.values()) {
    if (entry.name === preferredName && isCoverImageFormat(entry.format) && entry.bytes.byteLength > 0) {
      return entry;
    }
  }
  for (const entry of pkg.assets.values()) {
    const lower = entry.name.toLowerCase();
    if ((lower.includes("launch") || lower.includes("cover")) && isCoverImageFormat(entry.format) && entry.bytes.byteLength > 0) {
      return entry;
    }
  }
  return null;
}

/** Directly extracts the launch/cover PNG or JPEG asset from raw .mpxsim ZIP bytes without decoding WASM. */
export function extractMpxSimCover(zipBytes: Uint8Array): AppAssetEntry | null {
  if (
    zipBytes.byteLength < 4 ||
    zipBytes.byteLength > MAX_SIM_PACKAGE_BYTES ||
    zipBytes[0] !== 0x50 ||
    zipBytes[1] !== 0x4b ||
    zipBytes[2] !== 0x03 ||
    zipBytes[3] !== 0x04
  ) {
    return null;
  }
  try {
    const entries = unzipSync(zipBytes);
    const manifestEntry = entries["manifest.json"] ?? entries["app.json"];
    if (!manifestEntry) return null;
    const manifest = JSON.parse(new TextDecoder().decode(manifestEntry)) as MpxSimManifest;
    const assets = manifest.assets ?? [];
    const preferredName = manifest.launch_asset || "launch";
    const pick =
      assets.find((item) => item.name === preferredName && isCoverImageFormat(normalizeAssetFormat(item.format))) ??
      assets.find((item) => {
        const lower = item.name.toLowerCase();
        return (lower.includes("launch") || lower.includes("cover")) && isCoverImageFormat(normalizeAssetFormat(item.format));
      });
    if (!pick) return null;
    const cleanPath = pick.path.replace(/^\/+/, "");
    const raw = entries[cleanPath] ?? entries[`assets/${cleanPath}`];
    if (!raw || raw.byteLength === 0) return null;
    return {
      id: pick.id !== undefined ? pick.id >>> 0 : fnv1a32(pick.name),
      name: pick.name,
      format: normalizeAssetFormat(pick.format),
      bytes: raw,
      width: pick.width,
      height: pick.height,
    };
  } catch {
    return null;
  }
}

export function loadAppBuffer(bytes: Uint8Array, fileName: string): LoadedAppPackage {
  // Detect WASM magic (\0asm) vs ZIP magic (PK\x03\x04)
  if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d) {
    return loadSingleWasm(bytes, fileName);
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return loadMpxSimArchive(bytes, fileName);
  }
  throw new Error(`Unsupported package format for ${fileName}: expected .wasm or .mpxsim (.zip)`);
}
