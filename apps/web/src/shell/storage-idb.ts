// SPDX-License-Identifier: Apache-2.0
// IndexedDB persistence for:
// 1) Guest private KV (runtime_nvs), isolated by boardId + appId
// 2) User-installed .mpxsim / .wasm apps (virtual extension storage)
// 3) Persisted system settings (outer hostUiLang, device locale, theme, brightness, volume, Wi-Fi, auto-sleep, perf HUD, hidden built-ins)
// 4) Installed MPXBNDL language pack component bundles (virtual NOR system_store)

const DB_NAME = "micropixel-sim-storage";
const DB_VERSION = 3;
const KV_STORE_NAME = "kv_snapshots";
const APPS_STORE_NAME = "installed_apps";
const SETTINGS_STORE_NAME = "system_settings";
const LANG_PACKS_STORE_NAME = "language_packs";
const SETTINGS_GLOBAL_KEY = "global";

export interface StoredLanguagePack {
  locale: string;
  appId: string;
  version: string;
  sha256: string;
  sizeBytes: number;
  installedAt: number;
  bundleBytes: Uint8Array;
}

export interface StoredInstalledApp {
  id: string;
  appId: string;
  title: string;
  version: string;
  fileName: string;
  sizeBytes: number;
  installedAt: number;
  packageBytes: Uint8Array;
  coverBytes?: Uint8Array;
  coverMime?: string;
}

export interface PersistedSystemSettings {
  hostUiLang: "en" | "zh-CN";
  locale: string;
  packagerUrl: string;
  themeMode: number;
  brightness: number;
  volumePercent: number;
  muted: boolean;
  wifiEnabled: boolean;
  autoSleepEnabled: boolean;
  autoSleepMinutes: number;
  perfOverlayEnabled: boolean;
  hiddenBuiltinAppIds: string[];
}

export const DEFAULT_SYSTEM_SETTINGS: Readonly<PersistedSystemSettings> = {
  hostUiLang: "en",
  locale: "en",
  packagerUrl: "",
  themeMode: 0,
  brightness: 85,
  volumePercent: 80,
  muted: false,
  wifiEnabled: true,
  autoSleepEnabled: true,
  autoSleepMinutes: 5,
  perfOverlayEnabled: false,
  hiddenBuiltinAppIds: [],
};

const VALID_LOCALES = new Set(["en", "zh-CN", "zh-TW", "ja-JP", "ko-KR"]);
const VALID_SLEEP_MINUTES = new Set([1, 2, 5, 10, 15, 30, 60]);

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function normalizeSystemSettings(raw: Partial<PersistedSystemSettings> | null | undefined): PersistedSystemSettings {
  const src = raw ?? {};
  const hostUiLang: "en" | "zh-CN" =
    typeof src.hostUiLang === "string" && src.hostUiLang.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
  const locale = typeof src.locale === "string" && VALID_LOCALES.has(src.locale) ? src.locale : DEFAULT_SYSTEM_SETTINGS.locale;
  const rawPackagerUrl = typeof src.packagerUrl === "string" ? src.packagerUrl.trim().replace(/\/+$/, "") : "";
  const packagerUrl =
    rawPackagerUrl.startsWith("http://") || rawPackagerUrl.startsWith("https://") ? rawPackagerUrl : "";
  const themeMode = clampInt(src.themeMode, 0, 2, DEFAULT_SYSTEM_SETTINGS.themeMode);
  const brightness = clampInt(src.brightness, 0, 100, DEFAULT_SYSTEM_SETTINGS.brightness);
  const volumePercent = clampInt(src.volumePercent, 0, 100, DEFAULT_SYSTEM_SETTINGS.volumePercent);
  const muted = typeof src.muted === "boolean" ? src.muted : DEFAULT_SYSTEM_SETTINGS.muted;
  const wifiEnabled = typeof src.wifiEnabled === "boolean" ? src.wifiEnabled : DEFAULT_SYSTEM_SETTINGS.wifiEnabled;
  const autoSleepEnabled =
    typeof src.autoSleepEnabled === "boolean" ? src.autoSleepEnabled : DEFAULT_SYSTEM_SETTINGS.autoSleepEnabled;
  const rawSleepMin = clampInt(src.autoSleepMinutes, 1, 60, DEFAULT_SYSTEM_SETTINGS.autoSleepMinutes);
  const autoSleepMinutes = VALID_SLEEP_MINUTES.has(rawSleepMin) ? rawSleepMin : DEFAULT_SYSTEM_SETTINGS.autoSleepMinutes;
  const perfOverlayEnabled =
    typeof src.perfOverlayEnabled === "boolean" ? src.perfOverlayEnabled : DEFAULT_SYSTEM_SETTINGS.perfOverlayEnabled;
  const hiddenBuiltinAppIds = Array.isArray(src.hiddenBuiltinAppIds)
    ? Array.from(new Set(src.hiddenBuiltinAppIds.filter((x): x is string => typeof x === "string" && x.length > 0)))
    : [];

  return {
    hostUiLang,
    locale,
    packagerUrl,
    themeMode,
    brightness,
    volumePercent,
    muted,
    wifiEnabled,
    autoSleepEnabled,
    autoSleepMinutes,
    perfOverlayEnabled,
    hiddenBuiltinAppIds,
  };
}

function toUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(KV_STORE_NAME)) {
        db.createObjectStore(KV_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(APPS_STORE_NAME)) {
        db.createObjectStore(APPS_STORE_NAME, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(SETTINGS_STORE_NAME)) {
        db.createObjectStore(SETTINGS_STORE_NAME);
      }
      if (!db.objectStoreNames.contains(LANG_PACKS_STORE_NAME)) {
        db.createObjectStore(LANG_PACKS_STORE_NAME, { keyPath: "locale" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function loadKvSnapshot(boardId: string, appId: string): Promise<Record<string, string>> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(KV_STORE_NAME, "readonly");
      const req = tx.objectStore(KV_STORE_NAME).get(`${boardId}::${appId}`);
      req.onsuccess = () => resolve((req.result as Record<string, string> | undefined) ?? {});
      req.onerror = () => resolve({});
    });
  } catch {
    return {};
  }
}

export async function saveKvSnapshot(
  boardId: string,
  appId: string,
  entries: Record<string, string>,
): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KV_STORE_NAME, "readwrite");
      tx.objectStore(KV_STORE_NAME).put(entries, `${boardId}::${appId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IDB quota/private-mode errors
  }
}

export async function clearKvSnapshot(boardId: string, appId: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(KV_STORE_NAME, "readwrite");
      tx.objectStore(KV_STORE_NAME).delete(`${boardId}::${appId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore
  }
}

export async function listInstalledApps(): Promise<StoredInstalledApp[]> {
  try {
    const db = await openDb();
    const rawList = await new Promise<unknown[]>((resolve) => {
      const tx = db.transaction(APPS_STORE_NAME, "readonly");
      const req = tx.objectStore(APPS_STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
    const apps: StoredInstalledApp[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const packageBytes = toUint8Array(rec.packageBytes);
      if (typeof rec.id !== "string" || typeof rec.appId !== "string" || !packageBytes) continue;
      const coverBytes = toUint8Array(rec.coverBytes);
      apps.push({
        id: rec.id,
        appId: rec.appId,
        title: typeof rec.title === "string" && rec.title ? rec.title : rec.appId,
        version: typeof rec.version === "string" && rec.version ? rec.version : "0.0.0",
        fileName: typeof rec.fileName === "string" && rec.fileName ? rec.fileName : `${rec.appId}.mpxsim`,
        sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : packageBytes.byteLength,
        installedAt: typeof rec.installedAt === "number" ? rec.installedAt : 0,
        packageBytes,
        coverBytes,
        coverMime: typeof rec.coverMime === "string" ? rec.coverMime : undefined,
      });
    }
    apps.sort((a, b) => a.installedAt - b.installedAt || a.title.localeCompare(b.title));
    return apps;
  } catch {
    return [];
  }
}

export async function saveInstalledApp(app: StoredInstalledApp): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(APPS_STORE_NAME, "readwrite");
      tx.objectStore(APPS_STORE_NAME).put({
        ...app,
        packageBytes: new Uint8Array(app.packageBytes),
        coverBytes: app.coverBytes ? new Uint8Array(app.coverBytes) : undefined,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function deleteInstalledApp(id: string): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(APPS_STORE_NAME, "readwrite");
      tx.objectStore(APPS_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function clearInstalledApps(): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(APPS_STORE_NAME, "readwrite");
      tx.objectStore(APPS_STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function loadSystemSettings(): Promise<PersistedSystemSettings> {
  try {
    const db = await openDb();
    const raw = await new Promise<Partial<PersistedSystemSettings> | undefined>((resolve) => {
      const tx = db.transaction(SETTINGS_STORE_NAME, "readonly");
      const req = tx.objectStore(SETTINGS_STORE_NAME).get(SETTINGS_GLOBAL_KEY);
      req.onsuccess = () => resolve(req.result as Partial<PersistedSystemSettings> | undefined);
      req.onerror = () => resolve(undefined);
    });
    return normalizeSystemSettings(raw);
  } catch {
    return normalizeSystemSettings(null);
  }
}

export async function saveSystemSettings(settings: PersistedSystemSettings): Promise<boolean> {
  try {
    const db = await openDb();
    const normalized = normalizeSystemSettings(settings);
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE_NAME, "readwrite");
      tx.objectStore(SETTINGS_STORE_NAME).put(normalized, SETTINGS_GLOBAL_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function clearSystemSettings(): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SETTINGS_STORE_NAME, "readwrite");
      tx.objectStore(SETTINGS_STORE_NAME).delete(SETTINGS_GLOBAL_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function loadLanguagePack(locale: string): Promise<StoredLanguagePack | null> {
  try {
    const db = await openDb();
    const rec = await new Promise<Record<string, unknown> | undefined>((resolve) => {
      const tx = db.transaction(LANG_PACKS_STORE_NAME, "readonly");
      const req = tx.objectStore(LANG_PACKS_STORE_NAME).get(locale);
      req.onsuccess = () => resolve(req.result as Record<string, unknown> | undefined);
      req.onerror = () => resolve(undefined);
    });
    if (!rec || typeof rec.locale !== "string") return null;
    const bundleBytes = toUint8Array(rec.bundleBytes);
    if (!bundleBytes) return null;
    return {
      locale: rec.locale,
      appId: typeof rec.appId === "string" ? rec.appId : "",
      version: typeof rec.version === "string" ? rec.version : "1.0.0",
      sha256: typeof rec.sha256 === "string" ? rec.sha256 : "",
      sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : bundleBytes.byteLength,
      installedAt: typeof rec.installedAt === "number" ? rec.installedAt : 0,
      bundleBytes,
    };
  } catch {
    return null;
  }
}

export async function listLanguagePacks(): Promise<StoredLanguagePack[]> {
  try {
    const db = await openDb();
    const rawList = await new Promise<unknown[]>((resolve) => {
      const tx = db.transaction(LANG_PACKS_STORE_NAME, "readonly");
      const req = tx.objectStore(LANG_PACKS_STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
    const packs: StoredLanguagePack[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const bundleBytes = toUint8Array(rec.bundleBytes);
      if (typeof rec.locale !== "string" || !bundleBytes) continue;
      packs.push({
        locale: rec.locale,
        appId: typeof rec.appId === "string" ? rec.appId : "",
        version: typeof rec.version === "string" ? rec.version : "1.0.0",
        sha256: typeof rec.sha256 === "string" ? rec.sha256 : "",
        sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : bundleBytes.byteLength,
        installedAt: typeof rec.installedAt === "number" ? rec.installedAt : 0,
        bundleBytes,
      });
    }
    return packs;
  } catch {
    return [];
  }
}

export async function saveLanguagePack(pack: StoredLanguagePack): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LANG_PACKS_STORE_NAME, "readwrite");
      tx.objectStore(LANG_PACKS_STORE_NAME).put({
        ...pack,
        bundleBytes: new Uint8Array(pack.bundleBytes),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

/** Mirror firmware LanguagePacks::Cleanup(): retain only the active non-English pack in virtual NOR. */
export async function cleanupOtherLanguagePacks(keepLocale: string): Promise<void> {
  try {
    const existing = await listLanguagePacks();
    const db = await openDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(LANG_PACKS_STORE_NAME, "readwrite");
      const store = tx.objectStore(LANG_PACKS_STORE_NAME);
      for (const p of existing) {
        if (p.locale !== keepLocale) {
          store.delete(p.locale);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore IDB errors
  }
}

export async function clearLanguagePacks(): Promise<boolean> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LANG_PACKS_STORE_NAME, "readwrite");
      tx.objectStore(LANG_PACKS_STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}
