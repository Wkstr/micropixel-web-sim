// SPDX-License-Identifier: Apache-2.0
// Dedicated Web Worker for lazy-loaded in-browser wamrc-riscv32.wasm compilation.
// Never spawned on simulator startup; only instantiated on demand during Deploy.

export interface WamrcWorkerCompileRequest {
  type: "compile";
  id: number;
  wasmBytes: ArrayBuffer;
  sharedMemory: boolean;
  wasmUrl: string;
  jsUrl: string;
  cacheName: string;
}

export type WamrcWorkerResponse =
  | {
      type: "progress";
      id: number;
      stage: "cache-hit" | "downloading" | "instantiating" | "compiling";
      loaded?: number;
      total?: number;
      pct?: number;
    }
  | {
      type: "result";
      id: number;
      aotBytes: ArrayBuffer;
      fromCache: boolean;
      compileMs: number;
      wasmSizeBytes: number;
    }
  | {
      type: "error";
      id: number;
      message: string;
    };

interface EmscriptenWamrcModule {
  FS: {
    mkdir(path: string): void;
    analyzePath(path: string): { exists: boolean };
    writeFile(path: string, data: Uint8Array): void;
    readFile(path: string): Uint8Array;
  };
  callMain(args: string[]): number;
}

type CreateWamrcModuleFn = (opts: {
  noInitialRun?: boolean;
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module?: WebAssembly.Module) => void,
  ) => Record<string, unknown>;
}) => Promise<EmscriptenWamrcModule>;

let cachedKey = "";
let compiledWasmModule: WebAssembly.Module | null = null;
let cachedJsFactory: CreateWamrcModuleFn | null = null;
let cachedWasmByteLength = 0;

function post(msg: WamrcWorkerResponse, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    self.postMessage(msg, transfer);
  } else {
    self.postMessage(msg);
  }
}

async function fetchWithProgress(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const resp = await fetch(url, { mode: "cors", credentials: "omit" });
  if (!resp.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${resp.status} ${resp.statusText}`);
  }
  const contentType = resp.headers.get("content-type") || "application/octet-stream";
  const contentLength = Number(resp.headers.get("content-length") || "0");

  if (!resp.body || !onProgress) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    onProgress?.(buf.byteLength, contentLength || buf.byteLength);
    return { bytes: buf, contentType };
  }

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, contentLength);
    }
  }

  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, contentType };
}

async function loadAssetCached(opts: {
  url: string;
  cacheName: string;
  expectedMime: string;
  onProgress?: (loaded: number, total: number) => void;
}): Promise<{ bytes: Uint8Array; fromCache: boolean }> {
  let cache: Cache | null = null;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open(opts.cacheName);
      const hit = await cache.match(opts.url);
      if (hit && hit.ok) {
        const bytes = new Uint8Array(await hit.arrayBuffer());
        if (bytes.byteLength > 0) {
          return { bytes, fromCache: true };
        }
      }
    }
  } catch {
    // Cache Storage may be unavailable in opaque/restricted contexts; fall back to network.
    cache = null;
  }

  const fetched = await fetchWithProgress(opts.url, opts.onProgress);
  if (cache && fetched.bytes.byteLength > 0) {
    try {
      const storeResp = new Response(fetched.bytes.slice(), {
        status: 200,
        headers: {
          "Content-Type": opts.expectedMime,
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
      await cache.put(opts.url, storeResp);
    } catch {
      // Ignore quota/storage errors — compilation still succeeds from memory.
    }
  }
  return { bytes: fetched.bytes, fromCache: false };
}

async function ensureCompilerLoaded(req: WamrcWorkerCompileRequest): Promise<{
  wasmModule: WebAssembly.Module;
  createFactory: CreateWamrcModuleFn;
  fromCache: boolean;
  wasmSizeBytes: number;
}> {
  const key = `${req.cacheName}|${req.wasmUrl}|${req.jsUrl}`;
  if (cachedKey === key && compiledWasmModule && cachedJsFactory) {
    post({ type: "progress", id: req.id, stage: "cache-hit", pct: 100 });
    return {
      wasmModule: compiledWasmModule,
      createFactory: cachedJsFactory,
      fromCache: true,
      wasmSizeBytes: cachedWasmByteLength,
    };
  }

  const jsRes = await loadAssetCached({
    url: req.jsUrl,
    cacheName: req.cacheName,
    expectedMime: "application/javascript; charset=utf-8",
  });

  const wasmRes = await loadAssetCached({
    url: req.wasmUrl,
    cacheName: req.cacheName,
    expectedMime: "application/wasm",
    onProgress: (loaded, total) => {
      const pct = total > 0 ? Math.min(99, Math.round((loaded * 100) / total)) : undefined;
      post({ type: "progress", id: req.id, stage: "downloading", loaded, total, pct });
    },
  });

  const fromCache = jsRes.fromCache && wasmRes.fromCache;
  if (fromCache) {
    post({ type: "progress", id: req.id, stage: "cache-hit", pct: 100 });
  }

  post({ type: "progress", id: req.id, stage: "instantiating" });

  // Validate WASM magic before compiling
  if (
    wasmRes.bytes.byteLength < 8 ||
    wasmRes.bytes[0] !== 0x00 ||
    wasmRes.bytes[1] !== 0x61 ||
    wasmRes.bytes[2] !== 0x73 ||
    wasmRes.bytes[3] !== 0x6d
  ) {
    throw new Error(`Invalid wamrc-riscv32.wasm payload from ${req.wasmUrl} (missing \\0asm magic)`);
  }

  const wasmModule = await WebAssembly.compile(wasmRes.bytes as BufferSource);

  const jsBlobUrl = URL.createObjectURL(
    new Blob([jsRes.bytes as BlobPart], { type: "application/javascript" }),
  );
  let imported: { default?: CreateWamrcModuleFn; createWamrcModule?: CreateWamrcModuleFn };
  try {
    imported = (await import(/* @vite-ignore */ jsBlobUrl)) as {
      default?: CreateWamrcModuleFn;
      createWamrcModule?: CreateWamrcModuleFn;
    };
  } finally {
    URL.revokeObjectURL(jsBlobUrl);
  }

  const createFactory = imported.default ?? imported.createWamrcModule;
  if (typeof createFactory !== "function") {
    throw new Error(`Invalid wamrc-riscv32.mjs module from ${req.jsUrl}: missing createWamrcModule export`);
  }

  cachedKey = key;
  compiledWasmModule = wasmModule;
  cachedJsFactory = createFactory;
  cachedWasmByteLength = wasmRes.bytes.byteLength;

  return {
    wasmModule,
    createFactory,
    fromCache,
    wasmSizeBytes: wasmRes.bytes.byteLength,
  };
}

self.onmessage = async (ev: MessageEvent<WamrcWorkerCompileRequest>) => {
  const req = ev.data;
  if (!req || req.type !== "compile") return;

  try {
    const { wasmModule, createFactory, fromCache, wasmSizeBytes } = await ensureCompilerLoaded(req);
    post({ type: "progress", id: req.id, stage: "compiling" });

    const logs: string[] = [];
    const t0 = performance.now();

    const mod = await createFactory({
      noInitialRun: true,
      print: (line: string) => {
        if (line) logs.push(line);
      },
      printErr: (line: string) => {
        if (line) logs.push(line);
      },
      instantiateWasm(imports, successCallback) {
        WebAssembly.instantiate(wasmModule, imports)
          .then((instance) => successCallback(instance, wasmModule))
          .catch((err) => {
            post({
              type: "error",
              id: req.id,
              message: `Failed to instantiate wamrc-riscv32.wasm: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
        return {};
      },
    });

    if (!mod.FS.analyzePath("/tmp").exists) {
      mod.FS.mkdir("/tmp");
    }
    mod.FS.writeFile("/tmp/in.wasm", new Uint8Array(req.wasmBytes));

    // Exact MicroPixel ESP32-P4 / ESP32-S31 RISC-V AOT flags matching server/bundle_packager.py
    const args = [
      "--target=riscv32",
      "--target-abi=ilp32f",
      "--cpu=generic-rv32",
      "--cpu-features=+m,+a,+f,+c,+zicsr,+zifencei",
      "--bounds-checks=1",
      ...(req.sharedMemory ? ["--enable-multi-thread"] : []),
      "--enable-memory-profiling",
      "--disable-ref-types",
      "--disable-simd",
      "--opt-level=3",
      "--size-level=3",
      "--call-stack-features=ip,func-idx",
      "--enable-dump-call-stack",
      "-o",
      "/tmp/out.aot",
      "/tmp/in.wasm",
    ];

    let exitCode = 0;
    try {
      exitCode = mod.callMain(args);
    } catch (err) {
      // Emscripten ExitStatus throws on non-zero exit
      const maybeStatus = (err as { status?: number })?.status;
      if (typeof maybeStatus === "number") {
        exitCode = maybeStatus;
      } else {
        throw err;
      }
    }

    if (exitCode !== 0) {
      const detail = logs.slice(-8).join("\n") || `exit code ${exitCode}`;
      throw new Error(`wamrc-riscv32 failed (code ${exitCode}): ${detail}`);
    }

    if (!mod.FS.analyzePath("/tmp/out.aot").exists) {
      throw new Error(`wamrc-riscv32 did not produce /tmp/out.aot${logs.length ? `: ${logs.join("\n")}` : ""}`);
    }

    const outBytes = mod.FS.readFile("/tmp/out.aot");
    if (!outBytes || outBytes.byteLength === 0) {
      throw new Error("wamrc-riscv32 produced an empty AOT output");
    }

    // Copy into a fresh detached ArrayBuffer for zero-copy transfer
    const copy = new Uint8Array(outBytes.byteLength);
    copy.set(outBytes);
    const compileMs = Math.round(performance.now() - t0);

    post(
      {
        type: "result",
        id: req.id,
        aotBytes: copy.buffer,
        fromCache,
        compileMs,
        wasmSizeBytes,
      },
      [copy.buffer],
    );
  } catch (err) {
    post({
      type: "error",
      id: req.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
