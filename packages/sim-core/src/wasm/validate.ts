// SPDX-License-Identifier: Apache-2.0
import { ALLOWED_CORE_IMPORTS } from "../abi/generated.js";

export const DEFAULT_MAX_LINEAR_MEMORY_BYTES = 24 * 1024 * 1024; // 24 MiB Host runtime policy (384 pages)
export const ABSOLUTE_MAX_LINEAR_MEMORY_BYTES = 32 * 1024 * 1024; // 32 MiB ABI binary ceiling (512 pages)
const WASM_PAGE_SIZE = 65536;
const ALLOWED_SET = new Set<string>(ALLOWED_CORE_IMPORTS.map((s) => s.replace(/^micropixel_/, "")));

export interface WasmValidationOptions {
  maxLinearMemoryBytes?: number;
  requirePinnedMemory?: boolean;
}

export interface WasmValidationResult {
  ok: boolean;
  module?: WebAssembly.Module;
  errorCode?: string;
  errorDetail?: string;
  imports: Array<{ module: string; name: string; kind: string }>;
  exports: Array<{ name: string; kind: string }>;
  memoryLimits?: { initialPages: number; maxPages?: number };
}

function readLebU32(bytes: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const byte = bytes[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
    if (shift > 35) throw new Error("Invalid LEB128");
  }
  return [result >>> 0, pos];
}

/** Parse WASM memory section (section id 5) to inspect initial & declared max pages before instantiation. */
function parseMemoryLimits(bytes: Uint8Array): { initialPages: number; maxPages?: number } | undefined {
  if (bytes.length < 8) return undefined;
  let pos = 8;
  while (pos < bytes.length) {
    const sectionId = bytes[pos++];
    const [sectionSize, nextPos] = readLebU32(bytes, pos);
    pos = nextPos;
    const sectionEnd = pos + sectionSize;
    if (sectionEnd > bytes.length) return undefined;
    if (sectionId === 5) {
      const [count, p1] = readLebU32(bytes, pos);
      if (count < 1) return undefined;
      const flags = bytes[p1];
      const [initialPages, p2] = readLebU32(bytes, p1 + 1);
      if ((flags & 0x01) !== 0) {
        const [maxPages] = readLebU32(bytes, p2);
        return { initialPages, maxPages };
      }
      return { initialPages };
    }
    pos = sectionEnd;
  }
  return undefined;
}

function encodeLebU32(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

/** Rewrite WASM memory section (id=5) to cap maxPages at host policy ceiling (e.g. 128 pages = 8 MiB). */
function clampWasmMemoryMaxPages(bytes: Uint8Array, maxPages: number): Uint8Array {
  if (bytes.length < 8) return bytes;
  let pos = 8;
  while (pos < bytes.length) {
    const sectionIdOffset = pos;
    const sectionId = bytes[pos++];
    const [sectionSize, payloadStart] = readLebU32(bytes, pos);
    const sectionEnd = payloadStart + sectionSize;
    if (sectionEnd > bytes.length) return bytes;
    if (sectionId === 5) {
      const [count, p1] = readLebU32(bytes, payloadStart);
      if (count !== 1) return bytes;
      const flags = bytes[p1];
      const [initialPages, p2] = readLebU32(bytes, p1 + 1);
      const hasMax = (flags & 0x01) !== 0;
      const declaredMax = hasMax ? readLebU32(bytes, p2)[0] : undefined;
      if (hasMax && declaredMax !== undefined && declaredMax <= maxPages) {
        return bytes;
      }
      // Build new memory section payload: count=1, flags|0x01, initialPages, clamped maxPages
      const newPayload = [
        1,
        flags | 0x01,
        ...encodeLebU32(initialPages),
        ...encodeLebU32(maxPages),
      ];
      const newHeader = [5, ...encodeLebU32(newPayload.length)];
      const result = new Uint8Array(sectionIdOffset + newHeader.length + newPayload.length + (bytes.length - sectionEnd));
      result.set(bytes.subarray(0, sectionIdOffset), 0);
      result.set(newHeader, sectionIdOffset);
      result.set(newPayload, sectionIdOffset + newHeader.length);
      result.set(bytes.subarray(sectionEnd), sectionIdOffset + newHeader.length + newPayload.length);
      return result;
    }
    pos = sectionEnd;
  }
  return bytes;
}

export function validateGuestWasm(
  bytes: Uint8Array,
  options: WasmValidationOptions = {},
): WasmValidationResult {
  const maxBytes = options.maxLinearMemoryBytes ?? DEFAULT_MAX_LINEAR_MEMORY_BYTES;
  const maxAllowedPages = Math.floor(maxBytes / WASM_PAGE_SIZE);
  const absoluteMaxPages = Math.floor(ABSOLUTE_MAX_LINEAR_MEMORY_BYTES / WASM_PAGE_SIZE);

  if (
    bytes.byteLength < 8 ||
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d
  ) {
    return {
      ok: false,
      errorCode: "invalid_wasm_magic",
      errorDetail: "Payload is not a valid WebAssembly binary (bad magic header).",
      imports: [],
      exports: [],
    };
  }

  const memoryLimits = parseMemoryLimits(bytes);
  if (memoryLimits) {
    if (memoryLimits.initialPages > maxAllowedPages) {
      return {
        ok: false,
        errorCode: "linear_memory_limit_exceeded",
        errorDetail: `Initial linear memory (${memoryLimits.initialPages * WASM_PAGE_SIZE} B) exceeds ${maxBytes} B ceiling.`,
        imports: [],
        exports: [],
        memoryLimits,
      };
    }
    if (memoryLimits.maxPages !== undefined && memoryLimits.maxPages > absoluteMaxPages) {
      return {
        ok: false,
        errorCode: "linear_memory_limit_exceeded",
        errorDetail: `Declared max linear memory (${memoryLimits.maxPages * WASM_PAGE_SIZE} B) exceeds ${ABSOLUTE_MAX_LINEAR_MEMORY_BYTES} B ABI ceiling.`,
        imports: [],
        exports: [],
        memoryLimits,
      };
    }
  }

  // Enforce Host runtime linear memory ceiling (default 8 MiB) on memory.grow
  const effectiveBytes = clampWasmMemoryMaxPages(bytes, maxAllowedPages);

  let mod: WebAssembly.Module;
  try {
    mod = new WebAssembly.Module(effectiveBytes as BufferSource);
  } catch (err) {
    return {
      ok: false,
      errorCode: "wasm_compile_failed",
      errorDetail: err instanceof Error ? err.message : String(err),
      imports: [],
      exports: [],
    };
  }

  const imports = WebAssembly.Module.imports(mod).map((i) => ({
    module: i.module,
    name: i.name,
    kind: i.kind,
  }));
  const exportsList = WebAssembly.Module.exports(mod).map((e) => ({
    name: e.name,
    kind: e.kind,
  }));

  for (const imp of imports) {
    if (imp.module !== "micropixel") {
      return {
        ok: false,
        errorCode: "disallowed_import_module",
        errorDetail: `Import '${imp.module}.${imp.name}' rejected: only module 'micropixel' is permitted.`,
        imports,
        exports: exportsList,
      };
    }
    if (!ALLOWED_SET.has(imp.name)) {
      return {
        ok: false,
        errorCode: "disallowed_import_symbol",
        errorDetail: `Import 'micropixel.${imp.name}' is not in the 7 allowed ABI 2.0 core imports.`,
        imports,
        exports: exportsList,
      };
    }
  }

  const hasMemory = exportsList.some((e) => e.name === "memory" && e.kind === "memory");
  const hasStart = exportsList.some((e) => e.name === "__micropixel_start" && e.kind === "function");
  if (!hasMemory || !hasStart) {
    return {
      ok: false,
      errorCode: "missing_required_exports",
      errorDetail: `Guest module must export 'memory' and '__micropixel_start' (hasMemory=${hasMemory}, hasStart=${hasStart}).`,
      imports,
      exports: exportsList,
    };
  }

  return {
    ok: true,
    module: mod,
    imports,
    exports: exportsList,
    memoryLimits: memoryLimits
      ? { initialPages: memoryLimits.initialPages, maxPages: Math.min(memoryLimits.maxPages ?? maxAllowedPages, maxAllowedPages) }
      : undefined,
  };
}
