// SPDX-License-Identifier: Apache-2.0
// Pure TypeScript XIAO Pocket .ccapp / CCLP / MPXBNDL(LUA_CCLP) loader & zero-compile packager.

import { unzipSync, zipSync } from "fflate";
import { fnv1a32Bytes } from "../control/language-pack-bundle.js";
import {
  MPXBNDL_APP_ID_MAX_LENGTH,
  MPXBNDL_CORE_ABI_VERSION,
  MPXBNDL_EXTENT_ALIGNMENT,
  MPXBNDL_FRAMEWORK_ABI_VERSION,
  MPXBNDL_HEADER_SIZE,
  MPXBNDL_PACKAGE_METADATA_VERSION,
  MPXBNDL_SECTION_SIZE,
  MPXBNDL_VERSION,
  sanitizeBundleAppId,
} from "../control/bundle-packager.js";

export const KIND_APP_METADATA = 3;
export const KIND_LUA_CCLP = 5;
export const FORMAT_PACKAGE_METADATA_JSON = 7;
export const FORMAT_LUA_CCLP = 12;

export const MAX_CCLP_SOURCE_BYTES = 262144;
export const MAX_CCLP_PACKAGE_BYTES = 524288;
export const MAX_CCLP_MODULES = 64;

export interface PocketAppManifest {
  formatVersion?: number;
  abi?: number;
  id: string;
  name: string;
  version: string;
  entry: string;
  surface?: string;
  targets?: string[];
  capabilities?: {
    required?: string[];
    optional?: string[];
  };
  resources?: {
    sourceBytes?: number;
    moduleCount?: number;
    heapBytes?: number;
    timers?: number;
    eventBytes?: number;
  };
  description?: string;
}

export interface ParsedCclpEntry {
  path: string;
  offset: number;
  length: number;
  isAsset: boolean;
  bytes: Uint8Array;
}

export interface LoadedPocketLuaApp {
  appId: string;
  title: string;
  version: string;
  surface: "square" | "portrait" | "landscape";
  targets: string[];
  manifest: PocketAppManifest;
  cclpBytes: Uint8Array;
  entries: Map<string, ParsedCclpEntry>;
  assets: Map<string, Uint8Array>;
  sourceLabel: string;
}

// Synchronous pure-TS SHA-256 (FIPS 180-4) so CCLP packing works identically in Node & Browser Workers.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Bytes(input: Uint8Array): Uint8Array {
  const len = input.byteLength;
  const bitLenHi = Math.floor(len / 0x20000000);
  const bitLenLo = (len << 3) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const msg = new Uint8Array(paddedLen);
  msg.set(input, 0);
  msg[len] = 0x80;
  const dv = new DataView(msg.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = dv.getUint32(off + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false);
  odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false);
  odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false);
  odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false);
  odv.setUint32(28, h7, false);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).padStart(2, "0");
  }
  return s;
}

export function isCclpPayload(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 16 &&
    bytes[0] === 0x43 && // 'C'
    bytes[1] === 0x43 && // 'C'
    bytes[2] === 0x4c && // 'L'
    bytes[3] === 0x50 // 'P'
  );
}

export function isCcappArchive(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 30 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  try {
    const entries = unzipSync(bytes);
    return Boolean(entries["app.lua.bundle"] || entries["app.luap"]);
  } catch {
    return false;
  }
}

export function parseCclpEntries(bytes: Uint8Array): Map<string, ParsedCclpEntry> {
  if (!isCclpPayload(bytes)) {
    throw new Error("Not a valid CCLP payload");
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(4, true);
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported CCLP version: ${version}`);
  }
  const count = dv.getUint16(6, true);
  const indexBytes = dv.getUint32(8, true);
  const total = dv.getUint32(12, true);
  if (total !== bytes.byteLength || 16 + indexBytes > bytes.byteLength) {
    throw new Error("Invalid CCLP index geometry");
  }
  const dec = new TextDecoder();
  const out = new Map<string, ParsedCclpEntry>();
  let cursor = 16;
  for (let i = 0; i < count; i++) {
    if (cursor + 44 > 16 + indexBytes) throw new Error("Truncated CCLP record");
    const pathLen = dv.getUint16(cursor, true);
    const offset = dv.getUint32(cursor + 4, true);
    const length = dv.getUint32(cursor + 8, true);
    const path = dec.decode(bytes.subarray(cursor + 44, cursor + 44 + pathLen));
    const slice = bytes.subarray(offset, offset + length);
    out.set(path, {
      path,
      offset,
      length,
      isAsset: version === 2 && path.startsWith("assets/"),
      bytes: slice,
    });
    cursor += 44 + pathLen;
  }
  return out;
}

export function parseCcappArchive(zipBytes: Uint8Array, fileName = "app.ccapp"): LoadedPocketLuaApp {
  const entries = unzipSync(zipBytes);
  const manifestBytes = entries["manifest.json"] ?? entries["app.json"];
  const cclpBytes = entries["app.lua.bundle"] ?? entries["app.luap"];
  if (!cclpBytes || !isCclpPayload(cclpBytes)) {
    throw new Error(`Archive ${fileName} does not contain a valid CCLP Lua executable`);
  }
  const manifest: PocketAppManifest = manifestBytes
    ? (JSON.parse(new TextDecoder().decode(manifestBytes)) as PocketAppManifest)
    : {
        formatVersion: 4,
        abi: 1,
        id: `pocket.${fileName.replace(/\.(ccapp|zip)$/i, "")}`,
        name: fileName.replace(/\.(ccapp|zip)$/i, ""),
        version: "0.1.0",
        entry: "app.lua.bundle",
      };

  const cclpEntries = parseCclpEntries(cclpBytes);
  const assets = new Map<string, Uint8Array>();
  for (const entry of cclpEntries.values()) {
    if (entry.isAsset) {
      assets.set(entry.path.replace(/^assets\//, ""), entry.bytes);
    }
  }
  const rawSurface = (manifest.surface ?? "square").toLowerCase();
  const surface: LoadedPocketLuaApp["surface"] =
    rawSurface === "portrait" ? "portrait" : rawSurface === "landscape" ? "landscape" : "square";

  return {
    appId: manifest.id || `pocket.${fileName.replace(/\.(ccapp|zip)$/i, "")}`,
    title: manifest.name || manifest.id || fileName,
    version: manifest.version || "0.1.0",
    surface,
    targets: Array.isArray(manifest.targets) ? manifest.targets : ["pocket"],
    manifest,
    cclpBytes,
    entries: cclpEntries,
    assets,
    sourceLabel: fileName,
  };
}

/** Deterministic CCLP v1/v2 builder matching tools/codecraft/tools/package_lua.py byte-for-byte. */
export function packCclp(
  luaModules: Record<string, string | Uint8Array>,
  assets?: Record<string, Uint8Array>,
): Uint8Array {
  const enc = new TextEncoder();
  const combined = new Map<string, { bytes: Uint8Array; isAsset: boolean }>();
  for (const [name, content] of Object.entries(luaModules)) {
    const bytes = typeof content === "string" ? enc.encode(content) : content;
    if (bytes.byteLength === 0) throw new Error(`Empty Lua module: ${name}`);
    combined.set(name, { bytes, isAsset: false });
  }
  let hasAssets = false;
  if (assets) {
    for (const [name, bytes] of Object.entries(assets)) {
      const key = name.startsWith("assets/") ? name : `assets/${name}`;
      if (bytes.byteLength === 0) throw new Error(`Empty asset: ${key}`);
      combined.set(key, { bytes, isAsset: true });
      hasAssets = true;
    }
  }
  if (combined.size === 0 || combined.size > MAX_CCLP_MODULES) {
    throw new Error(`Module count must be 1..${MAX_CCLP_MODULES}`);
  }
  const ordered = [...combined.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let indexBytes = 0;
  let sourceBytes = 0;
  let payloadBytes = 0;
  const encodedPaths = ordered.map((name) => enc.encode(name));
  for (let i = 0; i < ordered.length; i++) {
    const item = combined.get(ordered[i])!;
    indexBytes += 44 + encodedPaths[i].byteLength;
    payloadBytes += item.bytes.byteLength;
    if (!item.isAsset) sourceBytes += item.bytes.byteLength;
  }
  const total = 16 + indexBytes + payloadBytes;
  if (sourceBytes > MAX_CCLP_SOURCE_BYTES || total > MAX_CCLP_PACKAGE_BYTES) {
    throw new Error(`CCLP exceeds limits (source=${sourceBytes}, total=${total})`);
  }

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  out.set([0x43, 0x43, 0x4c, 0x50], 0); // "CCLP"
  dv.setUint16(4, hasAssets ? 2 : 1, true);
  dv.setUint16(6, ordered.length, true);
  dv.setUint32(8, indexBytes, true);
  dv.setUint32(12, total, true);

  let recCursor = 16;
  let dataCursor = 16 + indexBytes;
  for (let i = 0; i < ordered.length; i++) {
    const item = combined.get(ordered[i])!;
    const pathBytes = encodedPaths[i];
    const digest = sha256Bytes(item.bytes);
    dv.setUint16(recCursor, pathBytes.byteLength, true);
    dv.setUint16(recCursor + 2, 0, true);
    dv.setUint32(recCursor + 4, dataCursor, true);
    dv.setUint32(recCursor + 8, item.bytes.byteLength, true);
    out.set(digest, recCursor + 12);
    out.set(pathBytes, recCursor + 44);
    out.set(item.bytes, dataCursor);
    recCursor += 44 + pathBytes.byteLength;
    dataCursor += item.bytes.byteLength;
  }
  return out;
}

/** Package raw Lua app + base CodeCraft SDK modules into a standard Manifest 4 .ccapp ZIP. */
export function packPocketLuaToCcapp(opts: {
  manifest: Partial<PocketAppManifest>;
  appLuaFiles: Record<string, string | Uint8Array>;
  baseSdkModules: Record<string, string>;
  assets?: Record<string, Uint8Array>;
}): { ccappBytes: Uint8Array; cclpBytes: Uint8Array; manifest: PocketAppManifest } {
  const modules: Record<string, string | Uint8Array> = { ...opts.baseSdkModules };
  for (const [rawPath, content] of Object.entries(opts.appLuaFiles)) {
    const norm = rawPath.startsWith("lua/") ? rawPath : `lua/${rawPath}`;
    modules[norm] = content;
  }
  if (!modules["lua/main.lua"]) {
    throw new Error("Pocket Lua app requires lua/main.lua");
  }
  const cclpBytes = packCclp(modules, opts.assets);
  const enc = new TextEncoder();
  const entryName = opts.manifest.entry || "app.lua.bundle";
  let sourceBytes = 0;
  let moduleCount = 0;
  for (const [k, v] of Object.entries(modules)) {
    if (!k.startsWith("assets/")) {
      moduleCount++;
      sourceBytes += typeof v === "string" ? enc.encode(v).byteLength : v.byteLength;
    }
  }
  const manifest: PocketAppManifest = {
    formatVersion: 4,
    abi: 1,
    id: opts.manifest.id || "local.pocket.lua_app",
    name: opts.manifest.name || "Pocket Lua App",
    version: opts.manifest.version || "0.1.0",
    entry: entryName,
    surface: opts.manifest.surface || "square",
    targets: opts.manifest.targets ?? ["pocket", "d1001"],
    capabilities: opts.manifest.capabilities ?? { required: ["display.surface@1"], optional: [] },
    resources: {
      sourceBytes,
      moduleCount,
      heapBytes: opts.manifest.resources?.heapBytes ?? 262144,
      timers: opts.manifest.resources?.timers ?? 8,
      eventBytes: opts.manifest.resources?.eventBytes ?? 4096,
    },
    description: opts.manifest.description ?? "",
  };
  const manifestJsonBytes = enc.encode(JSON.stringify(manifest, null, 2) + "\n");
  const integrityBytes = enc.encode(
    JSON.stringify(
      {
        algorithm: "sha256",
        files: {
          "manifest.json": bytesToHex(sha256Bytes(manifestJsonBytes)),
          [entryName]: bytesToHex(sha256Bytes(cclpBytes)),
        },
      },
      null,
      2,
    ) + "\n",
  );
  const ccappBytes = zipSync(
    {
      [entryName]: cclpBytes,
      "integrity.json": integrityBytes,
      "manifest.json": manifestJsonBytes,
    },
    { level: 6 },
  );
  return { ccappBytes, cclpBytes, manifest };
}

function alignUp(value: number, alignment: number): number {
  const rem = value % alignment;
  return rem === 0 ? value : value + (alignment - rem);
}

/**
 * Wrap a Pocket Lua CCLP payload into a standard MPXBNDL v1 binary with
 * KIND_LUA_CCLP (5) + FORMAT_LUA_CCLP (12), enabling zero-compile Web Serial MPX1
 * deployment directly to D1001 dual-engine MicroPixel firmware without wamrc.
 */
export function buildPocketLuaMpxBundle(opts: {
  cclpBytes: Uint8Array;
  appId: string;
  title: string;
  version?: string;
  surface?: "square" | "portrait" | "landscape";
}): { appId: string; title: string; version: string; bundleBytes: Uint8Array } {
  if (!isCclpPayload(opts.cclpBytes)) {
    throw new Error("Expected a valid CCLP payload");
  }
  const encoder = new TextEncoder();
  const cleanAppId = sanitizeBundleAppId(opts.appId);
  const appIdBytes = encoder.encode(cleanAppId);
  if (appIdBytes.byteLength > MPXBNDL_APP_ID_MAX_LENGTH) {
    throw new Error("app_id exceeds 64 ASCII bytes");
  }
  const displayTitle = opts.title.trim() || cleanAppId;
  const cleanVersion = opts.version && /^\d+\.\d+\.\d+$/.test(opts.version.trim()) ? opts.version.trim() : "0.1.0";

  const metaPayload = encoder.encode(
    JSON.stringify({
      schema_version: MPXBNDL_PACKAGE_METADATA_VERSION,
      package_type: "app",
      display_name: { default: "en", values: { en: displayTitle } },
      core_abi: MPXBNDL_CORE_ABI_VERSION,
      version: cleanVersion,
    }),
  );

  const surfaceFlags =
    opts.surface === "portrait" ? 2 : opts.surface === "landscape" ? 1 : 0;

  const sections = [
    { kind: KIND_LUA_CCLP, secId: 0, fmtId: FORMAT_LUA_CCLP, flags: surfaceFlags, payload: opts.cclpBytes },
    { kind: KIND_APP_METADATA, secId: 0, fmtId: FORMAT_PACKAGE_METADATA_JSON, flags: 0, payload: metaPayload },
  ];

  const tocOffset = MPXBNDL_HEADER_SIZE;
  let cursor = alignUp(tocOffset + sections.length * MPXBNDL_SECTION_SIZE, 64);
  const placements = sections.map((sec) => {
    cursor = alignUp(cursor, 64);
    const offset = cursor;
    cursor += sec.payload.byteLength;
    return { offset, sec };
  });

  const bundleSize = alignUp(cursor, MPXBNDL_EXTENT_ALIGNMENT);
  const image = new Uint8Array(bundleSize);
  const view = new DataView(image.buffer);

  image.set([0x4d, 0x50, 0x58, 0x42, 0x4e, 0x44, 0x4c, 0x00], 0); // "MPXBNDL\0"
  view.setUint32(8, MPXBNDL_VERSION, true);
  view.setUint32(12, MPXBNDL_HEADER_SIZE, true);
  view.setUint32(16, bundleSize, true);
  view.setUint32(20, tocOffset, true);
  image.set(appIdBytes, 24);
  view.setUint32(88, appIdBytes.byteLength, true);
  view.setUint32(92, sections.length, true);
  view.setUint32(96, MPXBNDL_FRAMEWORK_ABI_VERSION, true);
  view.setUint32(100, 0, true);
  view.setUint32(104, 0, true);
  const headerHash = fnv1a32Bytes(image.subarray(0, MPXBNDL_HEADER_SIZE));
  view.setUint32(104, headerHash, true);

  for (let i = 0; i < placements.length; i++) {
    const { offset, sec } = placements[i];
    const tocPos = tocOffset + i * MPXBNDL_SECTION_SIZE;
    view.setUint32(tocPos + 0, sec.kind, true);
    view.setUint32(tocPos + 4, sec.secId >>> 0, true);
    view.setUint32(tocPos + 8, offset, true);
    view.setUint32(tocPos + 12, sec.payload.byteLength, true);
    view.setUint32(tocPos + 16, fnv1a32Bytes(sec.payload), true);
    view.setUint32(tocPos + 20, sec.fmtId, true);
    view.setUint32(tocPos + 24, 0, true);
    view.setUint32(tocPos + 28, 0, true);
    view.setUint32(tocPos + 32, 0, true);
    view.setUint32(tocPos + 36, sec.flags, true);
    view.setUint32(tocPos + 40, 0, true);
    view.setUint32(tocPos + 44, 0, true);
    image.set(sec.payload, offset);
  }

  return { appId: cleanAppId, title: displayTitle, version: cleanVersion, bundleBytes: image };
}
