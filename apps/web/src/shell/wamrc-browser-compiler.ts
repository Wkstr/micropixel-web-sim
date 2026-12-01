// SPDX-License-Identifier: Apache-2.0
// Lazy-loading controller for in-browser wamrc-riscv32.wasm compilation.
// Strictly avoids any network fetch or worker creation until the user explicitly compiles.

import type { WamrcWorkerCompileRequest, WamrcWorkerResponse } from "./wamrc-worker.js";

export const WAMRC_CACHE_NAME = "micropixel-wamrc-riscv32-v1";

export interface WamrcAssetUrls {
  wasmUrl: string;
  jsUrl: string;
  sourceLabel: string;
}

export interface WamrcCacheStatus {
  supported: boolean;
  cached: boolean;
  cachedBytes: number;
  urls: WamrcAssetUrls;
}

export interface WamrcCompileProgress {
  stage: "cache-hit" | "downloading" | "instantiating" | "compiling";
  loaded?: number;
  total?: number;
  pct?: number;
}

export interface WamrcCompileResult {
  aotBytes: Uint8Array;
  fromCache: boolean;
  compileMs: number;
  wasmSizeBytes: number;
}

/**
 * Resolve wamrc-riscv32.wasm & wamrc-riscv32.mjs URLs.
 * Priority:
 *  1) Explicit URL query param (?wamrcUrl=...)
 *  2) Build-time CDN/Release base URL (VITE_WAMRC_URL)
 *  3) Same-origin relative static asset (./artifacts/wamrc/)
 *
 * Accepts either a directory URL (e.g. https://cdn.example.com/wamrc) or a direct .wasm URL.
 */
export function resolveWamrcAssetUrls(opts?: {
  queryParam?: string | null;
  envUrl?: string | null;
  pageHref?: string;
}): WamrcAssetUrls {
  const raw = (opts?.queryParam ?? "").trim() || (opts?.envUrl ?? "").trim();
  const baseHref = opts?.pageHref || (typeof location !== "undefined" ? location.href : "http://localhost/");

  if (raw) {
    const resolved = new URL(raw, baseHref).href;
    if (resolved.endsWith(".wasm")) {
      const jsUrl = resolved.replace(/\.wasm$/i, ".mjs");
      return { wasmUrl: resolved, jsUrl, sourceLabel: new URL(resolved).origin };
    }
    const baseDir = resolved.replace(/\/+$/, "");
    return {
      wasmUrl: `${baseDir}/wamrc-riscv32.wasm`,
      jsUrl: `${baseDir}/wamrc-riscv32.mjs`,
      sourceLabel: new URL(baseDir).origin,
    };
  }

  const wasmUrl = new URL("./artifacts/wamrc/wamrc-riscv32.wasm", baseHref).href;
  const jsUrl = new URL("./artifacts/wamrc/wamrc-riscv32.mjs", baseHref).href;
  return { wasmUrl, jsUrl, sourceLabel: "same-origin" };
}

/**
 * Check Cache Storage locally without making any network requests.
 */
export async function inspectWamrcCacheStatus(urls: WamrcAssetUrls): Promise<WamrcCacheStatus> {
  if (typeof caches === "undefined") {
    return { supported: false, cached: false, cachedBytes: 0, urls };
  }
  try {
    const cache = await caches.open(WAMRC_CACHE_NAME);
    const [wasmHit, jsHit] = await Promise.all([cache.match(urls.wasmUrl), cache.match(urls.jsUrl)]);
    if (wasmHit && wasmHit.ok && jsHit && jsHit.ok) {
      const cl = Number(wasmHit.headers.get("content-length") || "0");
      let cachedBytes = cl;
      if (!cachedBytes) {
        const blob = await wasmHit.blob();
        cachedBytes = blob.size;
      }
      return { supported: true, cached: true, cachedBytes, urls };
    }
    return { supported: true, cached: false, cachedBytes: 0, urls };
  } catch {
    return { supported: false, cached: false, cachedBytes: 0, urls };
  }
}

/**
 * Clear cached wamrc-riscv32.wasm & wamrc-riscv32.mjs from Cache Storage and terminate worker.
 */
export async function clearWamrcCache(): Promise<void> {
  terminateWamrcWorker();
  if (typeof caches !== "undefined") {
    try {
      await caches.delete(WAMRC_CACHE_NAME);
    } catch {
      // ignore
    }
  }
}

let workerInstance: Worker | null = null;
let nextRequestId = 1;

export function terminateWamrcWorker(): void {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
}

function getOrCreateWorker(): Worker {
  if (!workerInstance) {
    workerInstance = new Worker(new URL("./wamrc-worker.ts", import.meta.url), { type: "module" });
  }
  return workerInstance;
}

/**
 * Lazily load wamrc-riscv32.wasm (from Cache Storage or network) in a Web Worker
 * and compile raw Guest WASM bytes into MicroPixel RISC-V AOT v6 bytes.
 */
export async function compileRiscv32InBrowser(opts: {
  wasmBytes: Uint8Array;
  sharedMemory: boolean;
  urls: WamrcAssetUrls;
  onProgress?: (progress: WamrcCompileProgress) => void;
}): Promise<WamrcCompileResult> {
  const worker = getOrCreateWorker();
  const id = nextRequestId++;

  // Transfer a fresh copy so caller's buffer stays intact
  const copy = new Uint8Array(opts.wasmBytes.byteLength);
  copy.set(opts.wasmBytes);

  return new Promise<WamrcCompileResult>((resolve, reject) => {
    const cleanup = () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };

    const onMessage = (ev: MessageEvent<WamrcWorkerResponse>) => {
      const msg = ev.data;
      if (!msg || msg.id !== id) return;
      if (msg.type === "progress") {
        opts.onProgress?.({
          stage: msg.stage,
          loaded: msg.loaded,
          total: msg.total,
          pct: msg.pct,
        });
      } else if (msg.type === "result") {
        cleanup();
        resolve({
          aotBytes: new Uint8Array(msg.aotBytes),
          fromCache: msg.fromCache,
          compileMs: msg.compileMs,
          wasmSizeBytes: msg.wasmSizeBytes,
        });
      } else if (msg.type === "error") {
        cleanup();
        reject(new Error(msg.message));
      }
    };

    const onError = (ev: ErrorEvent) => {
      cleanup();
      terminateWamrcWorker();
      reject(new Error(ev.message || "wamrc-riscv32 Web Worker crashed"));
    };

    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);

    const req: WamrcWorkerCompileRequest = {
      type: "compile",
      id,
      wasmBytes: copy.buffer,
      sharedMemory: opts.sharedMemory,
      wasmUrl: opts.urls.wasmUrl,
      jsUrl: opts.urls.jsUrl,
      cacheName: WAMRC_CACHE_NAME,
    };
    worker.postMessage(req, [copy.buffer]);
  });
}
