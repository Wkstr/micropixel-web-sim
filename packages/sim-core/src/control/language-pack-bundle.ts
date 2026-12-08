// SPDX-License-Identifier: Apache-2.0
// Parser & verifier for MicroPixel MPXBNDL Component Font Language Packs
// (matches firmware/espressif/main/runtime/bundle/bundle_format.h & bundle_reader.c).

const MPXBNDL_MAGIC = [0x4d, 0x50, 0x58, 0x42, 0x4e, 0x44, 0x4c, 0x00] as const; // "MPXBNDL\0"
const HEADER_SIZE = 128;
const SECTION_SIZE = 48;
const MAX_SECTIONS = 128;
const MAX_APP_ID_LEN = 64;

const SECTION_KIND_AOT = 1;
const SECTION_KIND_APP_METADATA = 3;
const SECTION_KIND_FONT = 4;
const SECTION_KIND_LUA_CCLP = 5;
const FORMAT_AOT_RELOCATABLE = 1;
const FORMAT_PACKAGE_METADATA_JSON = 7;
const FORMAT_STATIC_TTF = 11;
const FORMAT_LUA_CCLP = 12;

export type MpxAotTarget = "riscv32-ilp32f" | "xtensa" | "unknown";

export interface ParsedAppBundleHeader {
  appId: string;
  version: string;
  title: string;
  target: MpxAotTarget;
  runtime?: "wasm" | "pocket_lua";
  bundleSize: number;
  sectionCount: number;
  aotSizeBytes: number;
  luaCclpSizeBytes?: number;
  pinnedMemory: boolean;
  sharedMemory: boolean;
}

export interface ParsedLanguagePackBundle {
  appId: string;
  version: string;
  languages: string[];
  fontBundle: string;
  charset: string;
  fontAssetName: string;
  fontHash: number;
  bundleSize: number;
  ttfBytes: Uint8Array;
}

export function fnv1a32Bytes(data: Uint8Array): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < data.byteLength; i++) {
    hash ^= data[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export function fnv1a32Text(text: string): number {
  return fnv1a32Bytes(new TextEncoder().encode(text));
}

export function isMpxBundle(bytes: Uint8Array): boolean {
  if (bytes.byteLength < HEADER_SIZE) return false;
  for (let i = 0; i < MPXBNDL_MAGIC.length; i++) {
    if (bytes[i] !== MPXBNDL_MAGIC[i]) return false;
  }
  return true;
}

/** Matches StaticTrueType() in firmware platform/lvgl/fonts/bounded_ttf_font.cpp. */
export function isStaticTrueTypeFont(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, false) !== 0x00010000) return false;
  const numTables = dv.getUint16(4, false);
  if (numTables === 0 || numTables > Math.floor((bytes.byteLength - 12) / 16)) return false;
  let hasGlyf = false;
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    const tag = dv.getUint32(off, false);
    const tableOff = dv.getUint32(off + 8, false);
    const tableLen = dv.getUint32(off + 12, false);
    if (tableOff > bytes.byteLength || tableLen > bytes.byteLength - tableOff) return false;
    if (tag === 0x66766172) return false; // 'fvar' (variable font unsupported)
    if (tag === 0x676c7966) hasGlyf = true; // 'glyf'
  }
  return hasGlyf;
}

/** Parse and verify a real MicroPixel MPXBNDL font component package (.bundle.bin). */
export function parseLanguagePackBundle(
  bytes: Uint8Array,
  expectedLocale?: string,
): ParsedLanguagePackBundle {
  if (!isMpxBundle(bytes)) {
    throw new Error("Invalid MPXBNDL header magic");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(8, true);
  const headerSize = dv.getUint32(12, true);
  const bundleSize = dv.getUint32(16, true);
  const tocOffset = dv.getUint32(20, true);
  const appIdLength = dv.getUint32(88, true);
  const sectionCount = dv.getUint32(92, true);
  const launchAssetId = dv.getUint32(100, true);

  if (version !== 1 || headerSize !== HEADER_SIZE) {
    throw new Error(`Unsupported MPXBNDL version/header (${version}/${headerSize})`);
  }
  if (bundleSize < HEADER_SIZE || bundleSize > bytes.byteLength) {
    throw new Error(`Invalid MPXBNDL bundle size (${bundleSize} > ${bytes.byteLength})`);
  }
  if (launchAssetId !== 0) {
    throw new Error("Font component bundle must not declare launch_asset_id");
  }
  if (appIdLength === 0 || appIdLength > MAX_APP_ID_LEN) {
    throw new Error(`Invalid MPXBNDL app_id_length (${appIdLength})`);
  }
  if (sectionCount === 0 || sectionCount > MAX_SECTIONS) {
    throw new Error(`Invalid MPXBNDL section_count (${sectionCount})`);
  }
  const tocEnd = tocOffset + sectionCount * SECTION_SIZE;
  if (tocOffset < HEADER_SIZE || tocEnd > bundleSize) {
    throw new Error("MPXBNDL TOC out of bounds");
  }

  const appId = new TextDecoder().decode(bytes.subarray(24, 24 + appIdLength));
  let metaRaw: Record<string, unknown> | null = null;
  let fontSection: { id: number; hash: number; bytes: Uint8Array } | null = null;

  for (let i = 0; i < sectionCount; i++) {
    const base = tocOffset + i * SECTION_SIZE;
    const kind = dv.getUint32(base, true);
    const id = dv.getUint32(base + 4, true);
    const offset = dv.getUint32(base + 8, true);
    const size = dv.getUint32(base + 12, true);
    const expectedHash = dv.getUint32(base + 16, true);
    const format = dv.getUint32(base + 20, true);

    if (offset < tocEnd || size === 0 || offset + size > bundleSize) {
      throw new Error(`MPXBNDL section ${i} out of bounds`);
    }
    const payload = bytes.subarray(offset, offset + size);
    const actualHash = fnv1a32Bytes(payload);
    if (actualHash !== expectedHash) {
      throw new Error(
        `MPXBNDL section ${i} hash mismatch (expected 0x${expectedHash.toString(16)}, got 0x${actualHash.toString(16)})`,
      );
    }

    if (kind === SECTION_KIND_APP_METADATA && format === FORMAT_PACKAGE_METADATA_JSON) {
      metaRaw = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
    } else if (kind === SECTION_KIND_FONT && format === FORMAT_STATIC_TTF) {
      fontSection = { id, hash: expectedHash, bytes: payload };
    }
  }

  if (!metaRaw) {
    throw new Error("MPXBNDL missing component metadata section");
  }
  if (metaRaw.package_type !== "component" || metaRaw.component_type !== "font") {
    throw new Error(`MPXBNDL is not a font component (got ${String(metaRaw.package_type)}/${String(metaRaw.component_type)})`);
  }
  const languages = Array.isArray(metaRaw.languages)
    ? metaRaw.languages.filter((x): x is string => typeof x === "string")
    : [];
  if (languages.length === 0) {
    throw new Error("MPXBNDL component metadata missing languages");
  }
  if (expectedLocale && !languages.includes(expectedLocale)) {
    throw new Error(`Language pack covers [${languages.join(", ")}], not ${expectedLocale}`);
  }
  const fontMeta = metaRaw.font as { asset?: unknown; format?: unknown } | undefined;
  if (
    !fontMeta ||
    typeof fontMeta.asset !== "string" ||
    (fontMeta.format !== "ttf" && fontMeta.format !== "static_ttf")
  ) {
    throw new Error("MPXBNDL component metadata does not declare a ttf font");
  }
  if (!fontSection) {
    throw new Error("MPXBNDL missing static_ttf font section");
  }
  if (fnv1a32Text(fontMeta.asset) !== fontSection.id) {
    throw new Error("MPXBNDL font section id does not match metadata font.asset");
  }
  if (!isStaticTrueTypeFont(fontSection.bytes)) {
    throw new Error("MPXBNDL font payload is not a valid static TrueType (glyf) font");
  }

  return {
    appId,
    version: typeof metaRaw.version === "string" ? metaRaw.version : "1.0.0",
    languages,
    fontBundle: typeof metaRaw.font_bundle === "string" ? metaRaw.font_bundle : "",
    charset: typeof metaRaw.charset === "string" ? metaRaw.charset : "",
    fontAssetName: fontMeta.asset,
    fontHash: fontSection.hash,
    bundleSize,
    ttfBytes: fontSection.bytes.slice(),
  };
}

/** Parse and verify a hardware MPXBNDL App Bundle (.bundle.bin / .mpk). */
export function parseAppBundleHeader(bytes: Uint8Array): ParsedAppBundleHeader {
  if (!isMpxBundle(bytes)) {
    throw new Error("Invalid MPXBNDL header magic");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(8, true);
  const headerSize = dv.getUint32(12, true);
  const bundleSize = dv.getUint32(16, true);
  const tocOffset = dv.getUint32(20, true);
  const appIdLength = dv.getUint32(88, true);
  const sectionCount = dv.getUint32(92, true);
  const storedHeaderHash = dv.getUint32(104, true);

  if (version !== 1 || headerSize !== HEADER_SIZE) {
    throw new Error(`Unsupported MPXBNDL version/header (${version}/${headerSize})`);
  }
  if (bundleSize < HEADER_SIZE || bundleSize > bytes.byteLength) {
    throw new Error(`Invalid MPXBNDL bundle size (${bundleSize} > ${bytes.byteLength})`);
  }
  if (appIdLength === 0 || appIdLength > MAX_APP_ID_LEN) {
    throw new Error(`Invalid MPXBNDL app_id_length (${appIdLength})`);
  }
  if (sectionCount === 0 || sectionCount > MAX_SECTIONS) {
    throw new Error(`Invalid MPXBNDL section_count (${sectionCount})`);
  }

  // Verify header FNV-1a32 hash (with header_hash field zeroed)
  const headerCopy = bytes.subarray(0, HEADER_SIZE).slice();
  headerCopy[104] = 0;
  headerCopy[105] = 0;
  headerCopy[106] = 0;
  headerCopy[107] = 0;
  if (storedHeaderHash !== 0 && fnv1a32Bytes(headerCopy) !== storedHeaderHash) {
    throw new Error("MPXBNDL header hash mismatch");
  }

  const tocEnd = tocOffset + sectionCount * SECTION_SIZE;
  if (tocOffset < HEADER_SIZE || tocEnd > bundleSize) {
    throw new Error("MPXBNDL TOC out of bounds");
  }

  const appId = new TextDecoder().decode(bytes.subarray(24, 24 + appIdLength));
  let aotSizeBytes = 0;
  let luaCclpSizeBytes = 0;
  let runtime: "wasm" | "pocket_lua" = "wasm";
  let target: MpxAotTarget = "unknown";
  let pinnedMemory = false;
  let sharedMemory = false;
  let appVersion = "0.1.0";
  let title = appId;

  for (let i = 0; i < sectionCount; i++) {
    const base = tocOffset + i * SECTION_SIZE;
    const kind = dv.getUint32(base, true);
    const offset = dv.getUint32(base + 8, true);
    const size = dv.getUint32(base + 12, true);
    const expectedHash = dv.getUint32(base + 16, true);
    const format = dv.getUint32(base + 20, true);
    const flags = dv.getUint32(base + 36, true);
    const reserved0 = dv.getUint32(base + 40, true);

    if (offset < tocEnd || size === 0 || offset + size > bundleSize) {
      throw new Error(`MPXBNDL section ${i} out of bounds`);
    }
    const payload = bytes.subarray(offset, offset + size);
    if (fnv1a32Bytes(payload) !== expectedHash) {
      throw new Error(`MPXBNDL section ${i} hash mismatch`);
    }

    if (kind === SECTION_KIND_AOT && format === FORMAT_AOT_RELOCATABLE) {
      aotSizeBytes = size;
      runtime = "wasm";
      target = reserved0 === 1 ? "riscv32-ilp32f" : reserved0 === 2 ? "xtensa" : "unknown";
      sharedMemory = (flags & 0x02) !== 0;
      pinnedMemory = (flags & 0x08) !== 0;
    } else if (kind === SECTION_KIND_LUA_CCLP && format === FORMAT_LUA_CCLP) {
      luaCclpSizeBytes = size;
      runtime = "pocket_lua";
      target = "unknown"; // Architecture-independent Lua source package
    } else if (kind === SECTION_KIND_APP_METADATA && format === FORMAT_PACKAGE_METADATA_JSON) {
      const meta = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
      if (meta.package_type !== "app") {
        throw new Error(`MPXBNDL is not an app bundle (package_type=${String(meta.package_type)})`);
      }
      if (typeof meta.version === "string" && meta.version) {
        appVersion = meta.version;
      }
      const dn = meta.display_name as { default?: unknown; values?: Record<string, unknown> } | undefined;
      if (dn?.values) {
        const def = typeof dn.default === "string" ? dn.values[dn.default] : undefined;
        const first = Object.values(dn.values).find((v) => typeof v === "string");
        if (typeof def === "string" && def) title = def;
        else if (typeof first === "string" && first) title = first;
      }
    }
  }

  if (aotSizeBytes === 0 && luaCclpSizeBytes === 0) {
    throw new Error("MPXBNDL app bundle missing AOT or LUA_CCLP section");
  }

  return {
    appId,
    version: appVersion,
    title,
    target,
    runtime,
    bundleSize,
    sectionCount,
    aotSizeBytes,
    luaCclpSizeBytes,
    pinnedMemory,
    sharedMemory,
  };
}
