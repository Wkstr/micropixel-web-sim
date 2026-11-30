// SPDX-License-Identifier: Apache-2.0
// Private Guest KV storage (Service 2) enforcing MicroPixel's runtime_nvs quotas:
// 16 KiB total per AppId, max 16 keys, max 15-byte key, max 4 KiB value,
// plus token-bucket write rate limiting.

import { ABI_CONSTANTS, Status } from "../abi/generated.js";

export interface KvStorageQuotas {
  maxTotalBytes: number;
  maxKeys: number;
  maxKeyBytes: number;
  maxValueBytes: number;
  /** Token-bucket capacity & refill rate (writes per second). */
  burstWrites: number;
  writesPerSecond: number;
}

export const DEFAULT_KV_QUOTAS: KvStorageQuotas = {
  maxTotalBytes: 16 * 1024,
  maxKeys: 16,
  maxKeyBytes: ABI_CONSTANTS.MICROPIXEL_STORAGE_MAX_KEY_BYTES,
  maxValueBytes: ABI_CONSTANTS.MICROPIXEL_STORAGE_MAX_VALUE_BYTES,
  burstWrites: 32,
  writesPerSecond: 16,
};

export interface KvPersistAdapter {
  onMutate?(entries: Record<string, string>): void;
}

export class AppKvStorage {
  private readonly store = new Map<string, Uint8Array>();
  private readonly quotas: KvStorageQuotas;
  private readonly persist?: KvPersistAdapter;
  private tokens: number;
  private lastRefillUs = 0n;
  public faultMode: "none" | "io_error" | "rate_limited" = "none";

  constructor(
    initial?: Record<string, Uint8Array | string>,
    quotas: Partial<KvStorageQuotas> = {},
    persist?: KvPersistAdapter,
  ) {
    this.quotas = { ...DEFAULT_KV_QUOTAS, ...quotas };
    this.tokens = this.quotas.burstWrites;
    this.persist = persist;
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        if (typeof v === "string") {
          this.store.set(k, base64ToBytes(v));
        } else {
          this.store.set(k, new Uint8Array(v));
        }
      }
    }
  }

  getUsedBytes(): number {
    let total = 0;
    for (const [k, v] of this.store) {
      total += new TextEncoder().encode(k).byteLength + v.byteLength;
    }
    return total;
  }

  getKeyCount(): number {
    return this.store.size;
  }

  getQuotas(): KvStorageQuotas {
    return this.quotas;
  }

  private validateKey(keyBytes: Uint8Array): string | null {
    if (keyBytes.byteLength === 0 || keyBytes.byteLength > this.quotas.maxKeyBytes) {
      return null;
    }
    for (let i = 0; i < keyBytes.byteLength; i++) {
      if (keyBytes[i] === 0) return null;
    }
    return new TextDecoder().decode(keyBytes);
  }

  private consumeWriteToken(nowUs: bigint): boolean {
    if (this.faultMode === "rate_limited") return false;
    if (nowUs > this.lastRefillUs) {
      const elapsedSec = Number(nowUs - this.lastRefillUs) / 1_000_000;
      this.tokens = Math.min(this.quotas.burstWrites, this.tokens + elapsedSec * this.quotas.writesPerSecond);
      this.lastRefillUs = nowUs;
    }
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private emitPersist(): void {
    if (!this.persist?.onMutate) return;
    const out: Record<string, string> = {};
    for (const [k, v] of this.store) {
      out[k] = bytesToBase64(v);
    }
    this.persist.onMutate(out);
  }

  get(keyBytes: Uint8Array): { status: number; value?: Uint8Array } {
    if (this.faultMode === "io_error") return { status: Status.MICROPIXEL_STATUS_INTERNAL };
    const key = this.validateKey(keyBytes);
    if (key === null) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    const val = this.store.get(key);
    if (!val) return { status: Status.MICROPIXEL_STATUS_NOT_FOUND };
    return { status: Status.MICROPIXEL_STATUS_OK, value: val };
  }

  set(keyBytes: Uint8Array, valueBytes: Uint8Array, nowUs: bigint): number {
    if (this.faultMode === "io_error") return Status.MICROPIXEL_STATUS_INTERNAL;
    const key = this.validateKey(keyBytes);
    if (key === null || valueBytes.byteLength > this.quotas.maxValueBytes) {
      return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    if (!this.consumeWriteToken(nowUs)) {
      return Status.MICROPIXEL_STATUS_RATE_LIMITED;
    }
    const existing = this.store.get(key);
    if (!existing && this.store.size >= this.quotas.maxKeys) {
      return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
    }
    const currentBytes = this.getUsedBytes();
    const prevContribution = existing ? keyBytes.byteLength + existing.byteLength : 0;
    const nextTotal = currentBytes - prevContribution + keyBytes.byteLength + valueBytes.byteLength;
    if (nextTotal > this.quotas.maxTotalBytes) {
      return Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED;
    }
    this.store.set(key, new Uint8Array(valueBytes));
    this.emitPersist();
    return Status.MICROPIXEL_STATUS_OK;
  }

  remove(keyBytes: Uint8Array, nowUs: bigint): number {
    if (this.faultMode === "io_error") return Status.MICROPIXEL_STATUS_INTERNAL;
    const key = this.validateKey(keyBytes);
    if (key === null) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    if (!this.consumeWriteToken(nowUs)) {
      return Status.MICROPIXEL_STATUS_RATE_LIMITED;
    }
    if (!this.store.delete(key)) {
      return Status.MICROPIXEL_STATUS_NOT_FOUND;
    }
    this.emitPersist();
    return Status.MICROPIXEL_STATUS_OK;
  }

  snapshot(): Record<string, Uint8Array> {
    const out: Record<string, Uint8Array> = {};
    for (const [k, v] of this.store) out[k] = new Uint8Array(v);
    return out;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return typeof btoa === "function" ? btoa(binary) : Buffer.from(bytes).toString("base64");
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, "base64"));
}
