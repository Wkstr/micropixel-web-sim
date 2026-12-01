// SPDX-License-Identifier: Apache-2.0
// Real-device LanguagePacks lifecycle for MicroPixel Web Simulator.
// Mirrors firmware host/fonts/language_packs.cpp + host/controller/host_controller.cpp:
//   Select -> Preflight (check cache/network/space) -> Confirm sheet ->
//   Stream official MPXBNDL component bundle -> SHA-256 + MPXBNDL verify ->
//   Persist in virtual NOR (IndexedDB) -> Transactional Apply (Prepare + Commit) -> Cleanup old packs.

import {
  SysUiLanguageDownloadState,
  parseLanguagePackBundle,
} from "@micropixel/sim-core";
import {
  cleanupOtherLanguagePacks,
  listLanguagePacks,
  loadLanguagePack,
  saveLanguagePack,
  type StoredLanguagePack,
} from "./storage-idb.js";

const VIRTUAL_NOR_SYSTEM_STORE_BYTES = 16 * 1024 * 1024; // 16 MiB virtual NOR system partition
const BUNDLEFS_DATA_BLOCK_BYTES = 64 * 1024; // MICROPIXEL_BUNDLE_EXTENT_ALIGNMENT

export interface LanguagePackCatalogEntry {
  locale: string;
  appId: string;
  version: string;
  releaseId?: string;
  sizeBytes: number;
  fontSizeBytes?: number;
  sha256: string;
  url?: string;
  upstreamUrl?: string;
  builtin?: boolean;
}

interface LanguagePackCatalogFile {
  schemaVersion: number;
  packs: LanguagePackCatalogEntry[];
}

export interface LanguagePackHostContext {
  isWifiEnabled(): boolean;
  stopRunningAppForLanguage(): boolean;
  setSysUiLanguagePackState(opts: {
    sheetOpen: boolean;
    state: number;
    selectedLocale: string;
    downloadBytes: number;
    requiredBytes: number;
    freeBytes: number;
    progress: number;
  }): void;
  applyLanguagePack(locale: string, ttfBytes: Uint8Array | null, version?: string): boolean;
  onLog(level: number, message: string): void;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return "";
}

async function fetchWithProgress(
  url: string,
  expectedBytes: number,
  signal: AbortSignal,
  onProgress: (percent: number) => void,
): Promise<Uint8Array> {
  const resp = await fetch(url, { signal });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const contentLength = Number(resp.headers.get("content-length") ?? "0") || expectedBytes;
  if (!resp.body) {
    const buf = new Uint8Array(await resp.arrayBuffer());
    onProgress(100);
    return buf;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      received += value.byteLength;
      if (contentLength > 0) {
        onProgress(Math.min(100, Math.round((received * 100) / contentLength)));
      }
    }
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress(100);
  return out;
}

export class LanguagePackManager {
  private catalog: Map<string, LanguagePackCatalogEntry> | null = null;
  private abortCtrl: AbortController | null = null;
  private pendingLocale: string | null = null;
  private pendingCachedPack: StoredLanguagePack | null = null;
  private pendingCatalogEntry: LanguagePackCatalogEntry | null = null;
  private pendingDownloadBytes = 0;
  private pendingRequiredBytes = 0;
  private pendingFreeBytes = VIRTUAL_NOR_SYSTEM_STORE_BYTES;
  private opSeq = 0;

  async loadCatalog(): Promise<Map<string, LanguagePackCatalogEntry>> {
    if (this.catalog) return this.catalog;
    const map = new Map<string, LanguagePackCatalogEntry>();
    map.set("en", {
      locale: "en",
      appId: "builtin.latin",
      version: "1.0.0",
      sizeBytes: 0,
      sha256: "",
      builtin: true,
    });
    try {
      const resp = await fetch("./artifacts/fonts/language-packs.json");
      if (resp.ok) {
        const data = (await resp.json()) as LanguagePackCatalogFile;
        for (const p of data.packs ?? []) {
          if (p.locale) map.set(p.locale, p);
        }
      }
    } catch {
      // Catalog load error handled during preflight
    }
    this.catalog = map;
    return map;
  }

  private async computeFreeBytes(): Promise<number> {
    const packs = await listLanguagePacks();
    const used = packs.reduce((sum, p) => sum + p.sizeBytes, 0);
    return Math.max(0, VIRTUAL_NOR_SYSTEM_STORE_BYTES - used);
  }

  /** Mirrors LanguagePacks::Restore(locale) on real device boot. */
  async restoreSavedLocale(savedLocale: string): Promise<{ locale: string; ttfBytes: Uint8Array | null; version?: string }> {
    if (!savedLocale || savedLocale === "en") {
      return { locale: "en", ttfBytes: null };
    }
    const cached = await loadLanguagePack(savedLocale);
    if (!cached) {
      return { locale: "en", ttfBytes: null };
    }
    try {
      const parsed = parseLanguagePackBundle(cached.bundleBytes, savedLocale);
      return { locale: savedLocale, ttfBytes: parsed.ttfBytes, version: parsed.version };
    } catch {
      return { locale: "en", ttfBytes: null };
    }
  }

  /** Step 1: User tapped a language in Settings -> Language (preflight check). */
  async startSelection(locale: string, ctx: LanguagePackHostContext): Promise<void> {
    this.cancel();
    const seq = ++this.opSeq;
    this.pendingLocale = locale;
    this.pendingCachedPack = null;
    this.pendingCatalogEntry = null;

    const freeBytes = await this.computeFreeBytes();
    if (seq !== this.opSeq) return;
    this.pendingFreeBytes = freeBytes;

    // English uses built-in Latin fonts (always cached, 0 B download, mirrors language_packs.cpp:75)
    if (locale === "en") {
      this.pendingDownloadBytes = 0;
      this.pendingRequiredBytes = 0;
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.CONFIRM,
        selectedLocale: locale,
        downloadBytes: 0,
        requiredBytes: 0,
        freeBytes,
        progress: 0,
      });
      return;
    }

    // Check virtual NOR BundleFS (IndexedDB) cache first
    const cached = await loadLanguagePack(locale);
    if (seq !== this.opSeq) return;
    const catalog = await this.loadCatalog();
    if (seq !== this.opSeq) return;
    const entry = catalog.get(locale) ?? null;
    this.pendingCatalogEntry = entry;

    let cacheValid = false;
    if (cached) {
      try {
        parseLanguagePackBundle(cached.bundleBytes, locale);
        if (!entry?.sha256 || cached.sha256 === entry.sha256) {
          cacheValid = true;
        }
      } catch {
        cacheValid = false;
      }
    }

    if (cacheValid && cached) {
      this.pendingCachedPack = cached;
      this.pendingDownloadBytes = 0;
      this.pendingRequiredBytes = 0;
      ctx.onLog(2, `Language pack ${locale} (${cached.appId} v${cached.version}) already cached in NOR storage.`);
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.CONFIRM,
        selectedLocale: locale,
        downloadBytes: 0,
        requiredBytes: 0,
        freeBytes,
        progress: 0,
      });
      return;
    }

    // Not cached: require Wi-Fi (mirrors real device Control API preflight)
    if (!ctx.isWifiEnabled() || !entry || !entry.url) {
      ctx.onLog(
        3,
        !ctx.isWifiEnabled()
          ? `Cannot check language pack ${locale}: Wi-Fi is disabled.`
          : `Language pack ${locale} is unavailable in catalog.`,
      );
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.FAILED,
        selectedLocale: locale,
        downloadBytes: 0,
        requiredBytes: 0,
        freeBytes,
        progress: 0,
      });
      return;
    }

    const downloadBytes = entry.sizeBytes;
    const requiredBytes = downloadBytes + BUNDLEFS_DATA_BLOCK_BYTES;
    this.pendingDownloadBytes = downloadBytes;
    this.pendingRequiredBytes = requiredBytes;

    if (requiredBytes > freeBytes) {
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.NO_SPACE,
        selectedLocale: locale,
        downloadBytes,
        requiredBytes,
        freeBytes,
        progress: 0,
      });
      return;
    }

    ctx.onLog(
      2,
      `Language pack preflight ${locale}: ${entry.appId} v${entry.version}, download=${downloadBytes} B, free=${freeBytes} B`,
    );
    ctx.setSysUiLanguagePackState({
      sheetOpen: true,
      state: SysUiLanguageDownloadState.CONFIRM,
      selectedLocale: locale,
      downloadBytes,
      requiredBytes,
      freeBytes,
      progress: 0,
    });
  }

  /** Step 2: User tapped Confirm in the LVGL action sheet. */
  async confirmSelection(locale: string, ctx: LanguagePackHostContext): Promise<void> {
    if (this.pendingLocale !== locale) {
      this.pendingLocale = locale;
    }
    const seq = ++this.opSeq;
    const freeBytes = this.pendingFreeBytes;

    // Mirror host_controller.cpp: stop running app before installing/activating language font
    if (!ctx.stopRunningAppForLanguage()) {
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.APP_RUNNING,
        selectedLocale: locale,
        downloadBytes: this.pendingDownloadBytes,
        requiredBytes: this.pendingRequiredBytes,
        freeBytes,
        progress: 0,
      });
      return;
    }

    // Switching back to English (built-in Latin, clears installed CJK font pack)
    if (locale === "en") {
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.APPLYING,
        selectedLocale: locale,
        downloadBytes: 0,
        requiredBytes: 0,
        freeBytes,
        progress: 95,
      });
      const ok = ctx.applyLanguagePack("en", null, "1.0.0");
      if (ok) {
        await cleanupOtherLanguagePacks("en");
        ctx.onLog(2, "Switched device language to en (built-in Latin fonts; cleared CJK language pack).");
      }
      return;
    }

    // Fast path: already cached in IndexedDB virtual NOR
    if (this.pendingCachedPack) {
      try {
        ctx.setSysUiLanguagePackState({
          sheetOpen: true,
          state: SysUiLanguageDownloadState.APPLYING,
          selectedLocale: locale,
          downloadBytes: 0,
          requiredBytes: 0,
          freeBytes,
          progress: 95,
        });
        const parsed = parseLanguagePackBundle(this.pendingCachedPack.bundleBytes, locale);
        const ok = ctx.applyLanguagePack(locale, parsed.ttfBytes, parsed.version);
        if (ok) {
          await cleanupOtherLanguagePacks(locale);
          ctx.onLog(2, `Activated cached MPXBNDL language pack ${parsed.appId} v${parsed.version} (${locale}).`);
        }
        return;
      } catch (err) {
        ctx.onLog(4, `Cached language pack ${locale} failed verification: ${String(err)}`);
      }
    }

    // Download official MPXBNDL component bundle
    const catalog = await this.loadCatalog();
    const entry = this.pendingCatalogEntry ?? catalog.get(locale);
    if (!entry || !entry.url || !ctx.isWifiEnabled()) {
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.FAILED,
        selectedLocale: locale,
        downloadBytes: this.pendingDownloadBytes,
        requiredBytes: this.pendingRequiredBytes,
        freeBytes,
        progress: 0,
      });
      return;
    }

    const ctrl = new AbortController();
    this.abortCtrl = ctrl;

    const pushProgress = (state: number, progress: number) => {
      if (seq !== this.opSeq) return;
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state,
        selectedLocale: locale,
        downloadBytes: entry.sizeBytes,
        requiredBytes: entry.sizeBytes + BUNDLEFS_DATA_BLOCK_BYTES,
        freeBytes,
        progress,
      });
    };

    try {
      pushProgress(SysUiLanguageDownloadState.DOWNLOADING, 2);
      const bundleBytes = await fetchWithProgress(entry.url, entry.sizeBytes, ctrl.signal, (dlPct) => {
        // Mirror remote_control_agent.cpp:1856: download phase maps 0..100% -> 0..70%
        pushProgress(SysUiLanguageDownloadState.DOWNLOADING, Math.max(2, Math.round((dlPct * 70) / 100)));
      });
      if (seq !== this.opSeq) return;

      // Verify SHA-256 (70% -> 80%)
      pushProgress(SysUiLanguageDownloadState.DOWNLOADING, 75);
      if (entry.sha256) {
        const actualSha = await sha256Hex(bundleBytes);
        if (actualSha && actualSha !== entry.sha256.toLowerCase()) {
          throw new Error(`SHA-256 mismatch (expected ${entry.sha256}, got ${actualSha})`);
        }
      }
      if (seq !== this.opSeq) return;

      // Verify MPXBNDL component structure & extract static TrueType TTF (80% -> 90%)
      pushProgress(SysUiLanguageDownloadState.DOWNLOADING, 85);
      const parsed = parseLanguagePackBundle(bundleBytes, locale);

      // Install to virtual NOR (IndexedDB) (90% -> 95%)
      pushProgress(SysUiLanguageDownloadState.DOWNLOADING, 95);
      await saveLanguagePack({
        locale,
        appId: parsed.appId,
        version: parsed.version,
        sha256: entry.sha256,
        sizeBytes: bundleBytes.byteLength,
        installedAt: Date.now(),
        bundleBytes,
      });
      if (seq !== this.opSeq) return;

      // Apply transactionally (Prepare + Commit in SysUI & Guest Core)
      pushProgress(SysUiLanguageDownloadState.APPLYING, 98);
      const ok = ctx.applyLanguagePack(locale, parsed.ttfBytes, parsed.version);
      if (!ok) {
        throw new Error("Prepare/Commit system language font failed");
      }
      await cleanupOtherLanguagePacks(locale);
      ctx.onLog(
        2,
        `Installed & activated ${parsed.appId} v${parsed.version} (${bundleBytes.byteLength} B MPXBNDL, ${parsed.ttfBytes.byteLength} B Noto TTF).`,
      );
    } catch (err) {
      if (ctrl.signal.aborted || seq !== this.opSeq) return;
      ctx.onLog(4, `Language pack ${locale} download/install failed: ${err instanceof Error ? err.message : String(err)}`);
      ctx.setSysUiLanguagePackState({
        sheetOpen: true,
        state: SysUiLanguageDownloadState.FAILED,
        selectedLocale: locale,
        downloadBytes: entry.sizeBytes,
        requiredBytes: entry.sizeBytes + BUNDLEFS_DATA_BLOCK_BYTES,
        freeBytes,
        progress: 0,
      });
    } finally {
      if (this.abortCtrl === ctrl) {
        this.abortCtrl = null;
      }
    }
  }

  /** Fetch & install a language pack headlessly (e.g. when URL ?locale=zh-CN is explicitly passed). */
  async ensureLocaleInstalledForUrl(locale: string): Promise<{ locale: string; ttfBytes: Uint8Array | null }> {
    if (!locale || locale === "en") return { locale: "en", ttfBytes: null };
    const restored = await this.restoreSavedLocale(locale);
    if (restored.locale === locale && restored.ttfBytes) {
      return restored;
    }
    const catalog = await this.loadCatalog();
    const entry = catalog.get(locale);
    if (!entry?.url) return { locale: "en", ttfBytes: null };
    try {
      const resp = await fetch(entry.url);
      if (!resp.ok) return { locale: "en", ttfBytes: null };
      const bundleBytes = new Uint8Array(await resp.arrayBuffer());
      const parsed = parseLanguagePackBundle(bundleBytes, locale);
      await saveLanguagePack({
        locale,
        appId: parsed.appId,
        version: parsed.version,
        sha256: entry.sha256,
        sizeBytes: bundleBytes.byteLength,
        installedAt: Date.now(),
        bundleBytes,
      });
      await cleanupOtherLanguagePacks(locale);
      return { locale, ttfBytes: parsed.ttfBytes };
    } catch {
      return { locale: "en", ttfBytes: null };
    }
  }

  cancel(): void {
    this.opSeq++;
    if (this.abortCtrl) {
      this.abortCtrl.abort();
      this.abortCtrl = null;
    }
    this.pendingLocale = null;
    this.pendingCachedPack = null;
    this.pendingCatalogEntry = null;
  }
}
