// SPDX-License-Identifier: Apache-2.0
// Pure TypeScript MPXBNDL v1 binary packager matching server/bundle_packager.py
// and tools/build_app_bundle.py byte-for-byte.

import { unzipSync } from "fflate";
import { fnv1a32Bytes } from "./language-pack-bundle.js";

export type AotTarget = "riscv32-ilp32f" | "xtensa";

export const MAX_PACKAGER_INPUT_BYTES = 32 * 1024 * 1024; // 32 MiB
export const MPXBNDL_VERSION = 1;
export const MPXBNDL_FRAMEWORK_ABI_VERSION = 1;
export const MPXBNDL_PACKAGE_METADATA_VERSION = 1;
export const MPXBNDL_CORE_ABI_VERSION = 2 << 16; // ABI 2.0 = 131072
export const MPXBNDL_EXTENT_ALIGNMENT = 64 * 1024;
export const MPXBNDL_APP_ID_MAX_LENGTH = 64;
export const MPXBNDL_HEADER_SIZE = 128;
export const MPXBNDL_SECTION_SIZE = 48;

const KIND_AOT = 1;
const KIND_ASSET = 2;
const KIND_APP_METADATA = 3;
const KIND_FONT = 4;

const FORMAT_AOT = 1;
const FORMAT_RAW_RGB888 = 2;
const FORMAT_JPEG = 3;
const FORMAT_PNG = 4;
const FORMAT_RAW_ARGB8888 = 5;
const FORMAT_UTF8 = 6;
const FORMAT_PACKAGE_METADATA_JSON = 7;
const FORMAT_FONT_CBIN = 8;
const FORMAT_OGG_OPUS = 9;
const FORMAT_RAW_RGB565 = 10;
const FORMAT_FONT_TTF = 11;

const ASSET_FORMATS: Record<string, number> = {
  raw_rgb888: FORMAT_RAW_RGB888,
  raw_bgr888: FORMAT_RAW_RGB888,
  jpeg: FORMAT_JPEG,
  jpg: FORMAT_JPEG,
  png: FORMAT_PNG,
  raw_argb8888: FORMAT_RAW_ARGB8888,
  raw_bgra8888: FORMAT_RAW_ARGB8888,
  utf8: FORMAT_UTF8,
  font_cbin: FORMAT_FONT_CBIN,
  lvgl_cbin_v1: FORMAT_FONT_CBIN,
  ogg_opus: FORMAT_OGG_OPUS,
  raw_rgb565: FORMAT_RAW_RGB565,
  font_ttf: FORMAT_FONT_TTF,
  static_ttf: FORMAT_FONT_TTF,
};

const AOT_TARGET_MASKS: Record<AotTarget, number> = {
  "riscv32-ilp32f": 1,
  xtensa: 2,
};

const AOT_FLAG_THREADING_DECLARED = 1 << 0;
const AOT_FLAG_SHARED_MEMORY = 1 << 1;
const AOT_FLAG_PINNED_MEMORY = 1 << 3;

export interface BundleTitleLocalized {
  default?: string;
  values?: Record<string, string>;
}

export interface BundleAssetInput {
  name: string;
  sectionId?: number;
  formatName: string;
  data: Uint8Array;
  width?: number;
  height?: number;
}

export interface ExtractedSimPackage {
  wasmBytes: Uint8Array;
  appId: string;
  title: string | BundleTitleLocalized;
  version: string;
  pinnedMemory: boolean;
  sharedMemory: boolean;
  launchAssetName?: string;
  assets: BundleAssetInput[];
}

export interface BuiltAppBundle {
  appId: string;
  title: string;
  version: string;
  target: AotTarget;
  bundleBytes: Uint8Array;
}

function alignUp(value: number, alignment: number): number {
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

export function sanitizeBundleAppId(raw: string): string {
  let cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .toLowerCase()
    .replace(/^[^a-z]+/, "");
  if (!cleaned) cleaned = "local.sim.app";
  if (!cleaned.includes(".")) cleaned = `local.${cleaned}`;
  return cleaned.slice(0, 63);
}

function pngDimensions(data: Uint8Array): [number, number] {
  if (
    data.length < 24 ||
    data[0] !== 0x89 ||
    data[1] !== 0x50 ||
    data[2] !== 0x4e ||
    data[3] !== 0x47 ||
    data[4] !== 0x0d ||
    data[5] !== 0x0a ||
    data[6] !== 0x1a ||
    data[7] !== 0x0a ||
    data[12] !== 0x49 ||
    data[13] !== 0x48 ||
    data[14] !== 0x44 ||
    data[15] !== 0x52
  ) {
    throw new Error("Invalid PNG asset header");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const w = view.getUint32(16, false);
  const h = view.getUint32(20, false);
  if (w === 0 || h === 0) throw new Error("Invalid PNG dimensions");
  return [w, h];
}

function jpegDimensions(data: Uint8Array): [number, number] {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    throw new Error("Invalid JPEG asset header");
  }
  const sofMarkers = new Set([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ]);
  let i = 2;
  const n = data.length;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  while (i + 3 < n) {
    while (i < n && data[i] !== 0xff) i++;
    while (i < n && data[i] === 0xff) i++;
    if (i >= n) break;
    const marker = data[i++];
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (i + 2 > n) break;
    const segLen = view.getUint16(i, false);
    if (segLen < 2 || i + segLen > n) break;
    if (sofMarkers.has(marker) && segLen >= 7) {
      const h = view.getUint16(i + 3, false);
      const w = view.getUint16(i + 5, false);
      if (w > 0 && h > 0) return [w, h];
    }
    i += segLen;
  }
  throw new Error("Could not parse JPEG dimensions");
}

/** Inspect WASM memory/import sections for shared memory flag (0x02). */
export function wasmUsesSharedMemory(wasmBytes: Uint8Array): boolean {
  if (
    wasmBytes.length < 8 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  ) {
    return false;
  }
  let pos = 8;
  const n = wasmBytes.length;

  const readU32 = (): number => {
    let res = 0;
    let shift = 0;
    while (pos < n) {
      const b = wasmBytes[pos++];
      res |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) return res >>> 0;
      shift += 7;
    }
    return res >>> 0;
  };

  while (pos < n) {
    const secId = wasmBytes[pos++];
    const secLen = readU32();
    const secEnd = Math.min(n, pos + secLen);
    if (secId === 5) {
      // Memory section
      const count = readU32();
      for (let i = 0; i < count && pos < secEnd; i++) {
        const flags = wasmBytes[pos++];
        readU32();
        if (flags & 0x01) readU32();
        if (flags & 0x02) return true;
      }
    } else if (secId === 2) {
      // Import section
      const count = readU32();
      for (let i = 0; i < count && pos < secEnd; i++) {
        const modLen = readU32();
        pos += modLen;
        const nameLen = readU32();
        pos += nameLen;
        if (pos >= secEnd) break;
        const kind = wasmBytes[pos++];
        if (kind === 0) {
          readU32();
        } else if (kind === 1) {
          pos += 1;
          const fl = pos < secEnd ? wasmBytes[pos++] : 0;
          readU32();
          if (fl & 0x01) readU32();
        } else if (kind === 2) {
          const fl = pos < secEnd ? wasmBytes[pos++] : 0;
          readU32();
          if (fl & 0x01) readU32();
          if (fl & 0x02) return true;
        } else if (kind === 3) {
          pos += 2;
        }
      }
    }
    pos = secEnd;
  }
  return false;
}

/** Extract WASM + metadata + assets from a .mpxsim ZIP archive or raw .wasm payload. */
export function extractSimPackageForAot(
  inputBytes: Uint8Array,
  overrides?: { appId?: string; title?: string; version?: string },
): ExtractedSimPackage {
  if (!inputBytes || inputBytes.byteLength === 0) {
    throw new Error("Empty input payload");
  }
  if (inputBytes.byteLength > MAX_PACKAGER_INPUT_BYTES) {
    throw new Error(`Payload exceeds limit (${MAX_PACKAGER_INPUT_BYTES} bytes)`);
  }

  let appId = overrides?.appId || "local.sim.app";
  let title: string | BundleTitleLocalized = overrides?.title || appId;
  let version = overrides?.version || "0.1.0";
  let pinnedMemory = false;
  let launchAssetName: string | undefined;
  const assets: BundleAssetInput[] = [];
  let wasmBytes: Uint8Array;

  if (
    inputBytes.length >= 4 &&
    inputBytes[0] === 0x50 &&
    inputBytes[1] === 0x4b &&
    inputBytes[2] === 0x03 &&
    inputBytes[3] === 0x04
  ) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(inputBytes);
    } catch (err) {
      throw new Error(`Corrupt .mpxsim ZIP archive: ${err instanceof Error ? err.message : String(err)}`);
    }
    const manifestRaw = entries["manifest.json"];
    if (!manifestRaw) {
      throw new Error(".mpxsim archive missing manifest.json");
    }
    const manifest = JSON.parse(new TextDecoder().decode(manifestRaw)) as {
      wasm?: string;
      app_id?: string;
      title?: string | BundleTitleLocalized;
      version?: string;
      pinned_memory?: boolean;
      launch_asset?: string;
      assets?: Array<{
        path?: string;
        name?: string;
        format?: string;
        id?: number;
        width?: number;
        height?: number;
      }>;
    };
    const wasmEntryName = String(manifest.wasm || "app.wasm");
    const wasmEntry = entries[wasmEntryName];
    if (!wasmEntry) {
      throw new Error(`.mpxsim archive missing ${wasmEntryName}`);
    }
    wasmBytes = wasmEntry;
    appId = overrides?.appId || String(manifest.app_id || appId);
    title = overrides?.title || manifest.title || appId;
    version = overrides?.version || String(manifest.version || version);
    pinnedMemory = Boolean(manifest.pinned_memory);
    launchAssetName = manifest.launch_asset || undefined;

    for (const item of manifest.assets ?? []) {
      const assetPath = String(item.path || "");
      if (!assetPath || !(assetPath in entries)) continue;
      const baseStem = assetPath.split("/").pop()?.replace(/\.[^.]+$/, "") || "asset";
      const ext = assetPath.includes(".") ? assetPath.split(".").pop() || "" : "";
      const assetName = String(item.name || baseStem);
      const assetFmt = String(item.format || ext).toLowerCase();
      const assetId = item.id !== undefined ? item.id >>> 0 : fnv1a32Bytes(new TextEncoder().encode(assetName));
      assets.push({
        name: assetName,
        sectionId: assetId,
        formatName: assetFmt,
        data: entries[assetPath],
        width: Number(item.width || 0),
        height: Number(item.height || 0),
      });
    }
  } else if (
    inputBytes.length >= 4 &&
    inputBytes[0] === 0x00 &&
    inputBytes[1] === 0x61 &&
    inputBytes[2] === 0x73 &&
    inputBytes[3] === 0x6d
  ) {
    wasmBytes = inputBytes;
  } else {
    throw new Error("Unsupported input format: expected .mpxsim (ZIP) or raw .wasm");
  }

  return {
    wasmBytes,
    appId,
    title,
    version,
    pinnedMemory,
    sharedMemory: wasmUsesSharedMemory(wasmBytes),
    launchAssetName,
    assets,
  };
}

/** Build a hardware-ready MPXBNDL v1 (.bundle.bin) binary from compiled AOT bytes + metadata + assets. */
export function buildAppBundleBytes(opts: {
  aotBytes: Uint8Array;
  target: AotTarget;
  appId: string;
  title: string | BundleTitleLocalized;
  version?: string;
  assets?: BundleAssetInput[];
  launchAssetName?: string;
  pinnedMemory?: boolean;
  sharedMemory?: boolean;
}): BuiltAppBundle {
  const { aotBytes, target } = opts;
  if (!(target in AOT_TARGET_MASKS)) {
    throw new Error(`Unsupported AOT target: ${target}`);
  }
  if (!aotBytes || aotBytes.byteLength === 0) {
    throw new Error("AOT payload is empty");
  }

  const encoder = new TextEncoder();
  const cleanAppId = sanitizeBundleAppId(opts.appId);
  const appIdBytes = encoder.encode(cleanAppId);
  if (appIdBytes.byteLength > MPXBNDL_APP_ID_MAX_LENGTH) {
    throw new Error("app_id exceeds 64 ASCII bytes");
  }

  let displayTitle: string;
  let displayNameObj: { default: string; values: Record<string, string> };
  if (typeof opts.title === "object" && opts.title !== null && opts.title.values && Object.keys(opts.title.values).length > 0) {
    const defaultLoc = String(opts.title.default || "en");
    const titleValues: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.title.values)) {
      if (typeof v === "string" && v.length > 0) titleValues[String(k)] = v;
    }
    displayTitle = titleValues[defaultLoc] || Object.values(titleValues)[0] || cleanAppId;
    displayNameObj = { default: defaultLoc, values: titleValues };
  } else {
    const raw = typeof opts.title === "string" ? opts.title.trim() : "";
    displayTitle = raw || cleanAppId;
    displayNameObj = { default: "en", values: { en: displayTitle } };
  }

  const rawVer = typeof opts.version === "string" ? opts.version.trim() : "";
  const cleanVersion = /^\d+\.\d+\.\d+$/.test(rawVer) ? rawVer : "0.1.0";

  const metaPayload = encoder.encode(
    JSON.stringify({
      schema_version: MPXBNDL_PACKAGE_METADATA_VERSION,
      package_type: "app",
      display_name: displayNameObj,
      core_abi: MPXBNDL_CORE_ABI_VERSION,
      version: cleanVersion,
    }),
  );

  interface SectionSpec {
    kind: number;
    secId: number;
    fmtId: number;
    w: number;
    h: number;
    stride: number;
    payload: Uint8Array;
  }

  const sections: SectionSpec[] = [
    { kind: KIND_AOT, secId: 0, fmtId: FORMAT_AOT, w: 0, h: 0, stride: 0, payload: aotBytes },
    { kind: KIND_APP_METADATA, secId: 0, fmtId: FORMAT_PACKAGE_METADATA_JSON, w: 0, h: 0, stride: 0, payload: metaPayload },
  ];

  let launchAssetId = 0;
  const seenIds = new Set<string>();
  for (const asset of opts.assets ?? []) {
    const fmtId = ASSET_FORMATS[asset.formatName.toLowerCase()];
    if (fmtId === undefined) continue;
    const kind = fmtId === FORMAT_FONT_CBIN || fmtId === FORMAT_FONT_TTF ? KIND_FONT : KIND_ASSET;
    let w = asset.width ?? 0;
    let h = asset.height ?? 0;
    let stride = 0;
    if (fmtId === FORMAT_PNG) {
      [w, h] = pngDimensions(asset.data);
    } else if (fmtId === FORMAT_JPEG) {
      [w, h] = jpegDimensions(asset.data);
    } else if (fmtId === FORMAT_RAW_RGB888) {
      stride = w * 3;
    } else if (fmtId === FORMAT_RAW_ARGB8888) {
      stride = w * 4;
    } else if (fmtId === FORMAT_RAW_RGB565) {
      stride = w * 2;
    } else if (
      fmtId === FORMAT_FONT_CBIN ||
      fmtId === FORMAT_FONT_TTF ||
      fmtId === FORMAT_OGG_OPUS ||
      fmtId === FORMAT_UTF8
    ) {
      w = 0;
      h = 0;
      stride = 0;
    }

    const secId = (asset.sectionId && asset.sectionId !== 0 ? asset.sectionId : fnv1a32Bytes(encoder.encode(asset.name))) >>> 0;
    const dedupKey = `${kind}:${secId}`;
    if (seenIds.has(dedupKey)) continue;
    seenIds.add(dedupKey);
    sections.push({ kind, secId, fmtId, w, h, stride, payload: asset.data });
    if (
      opts.launchAssetName &&
      asset.name === opts.launchAssetName &&
      (fmtId === FORMAT_PNG || fmtId === FORMAT_JPEG)
    ) {
      launchAssetId = secId;
    }
  }

  let aotFlags = AOT_FLAG_THREADING_DECLARED;
  if (opts.sharedMemory) aotFlags |= AOT_FLAG_SHARED_MEMORY;
  if (opts.pinnedMemory) aotFlags |= AOT_FLAG_PINNED_MEMORY;
  const aotTargetMask = AOT_TARGET_MASKS[target];

  const tocOffset = MPXBNDL_HEADER_SIZE;
  let cursor = alignUp(tocOffset + sections.length * MPXBNDL_SECTION_SIZE, 64);

  const placements: Array<{ offset: number; section: SectionSpec }> = [];
  for (const sec of sections) {
    cursor = alignUp(cursor, 64);
    placements.push({ offset: cursor, section: sec });
    cursor += sec.payload.byteLength;
  }

  const bundleSize = alignUp(cursor, MPXBNDL_EXTENT_ALIGNMENT);
  const image = new Uint8Array(bundleSize);
  const view = new DataView(image.buffer);

  // Header magic "MPXBNDL\0"
  image.set([0x4d, 0x50, 0x58, 0x42, 0x4e, 0x44, 0x4c, 0x00], 0);
  view.setUint32(8, MPXBNDL_VERSION, true);
  view.setUint32(12, MPXBNDL_HEADER_SIZE, true);
  view.setUint32(16, bundleSize, true);
  view.setUint32(20, tocOffset, true);
  image.set(appIdBytes, 24);
  view.setUint32(88, appIdBytes.byteLength, true);
  view.setUint32(92, sections.length, true);
  view.setUint32(96, MPXBNDL_FRAMEWORK_ABI_VERSION, true);
  view.setUint32(100, launchAssetId >>> 0, true);
  // Header hash over first 128 bytes with hash field = 0
  view.setUint32(104, 0, true);
  const headerHash = fnv1a32Bytes(image.subarray(0, MPXBNDL_HEADER_SIZE));
  view.setUint32(104, headerHash, true);

  // TOC entries + section payloads
  for (let i = 0; i < placements.length; i++) {
    const { offset, section } = placements[i];
    const tocPos = tocOffset + i * MPXBNDL_SECTION_SIZE;
    view.setUint32(tocPos + 0, section.kind, true);
    view.setUint32(tocPos + 4, section.secId >>> 0, true);
    view.setUint32(tocPos + 8, offset, true);
    view.setUint32(tocPos + 12, section.payload.byteLength, true);
    view.setUint32(tocPos + 16, fnv1a32Bytes(section.payload), true);
    view.setUint32(tocPos + 20, section.fmtId, true);
    view.setUint32(tocPos + 24, section.w, true);
    view.setUint32(tocPos + 28, section.h, true);
    view.setUint32(tocPos + 32, section.stride, true);
    view.setUint32(tocPos + 36, section.kind === KIND_AOT ? aotFlags : 0, true);
    view.setUint32(tocPos + 40, section.kind === KIND_AOT ? aotTargetMask : 0, true);
    view.setUint32(tocPos + 44, 0, true);

    image.set(section.payload, offset);
  }

  return {
    appId: cleanAppId,
    title: displayTitle,
    version: cleanVersion,
    target,
    bundleBytes: image,
  };
}
