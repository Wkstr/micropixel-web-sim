// SPDX-License-Identifier: Apache-2.0
// IndexedDB persistence for Guest private KV (runtime_nvs), isolated by boardId + appId.

const DB_NAME = "micropixel-sim-storage";
const STORE_NAME = "kv_snapshots";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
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
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(`${boardId}::${appId}`);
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
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(entries, `${boardId}::${appId}`);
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
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(`${boardId}::${appId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore
  }
}
