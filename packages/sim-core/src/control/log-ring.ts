// SPDX-License-Identifier: Apache-2.0
// Bounded structured log ring aligned with MicroPixel's SystemLogBuffer
// (firmware/espressif/main/host/logging/system_log_buffer.hpp).

import { ABI_CONSTANTS, LogLevel } from "../abi/generated.js";

export type LogSource = "host" | "app";
export type LogSourceFilter = "all" | "host" | "app";

export interface LogEntry {
  sequence: number;
  timestampUs: number;
  level: number;
  source: LogSource;
  appId: string;
  message: string;
}

export interface LogReadCursor {
  appSessionId?: string | null;
  afterSequence?: number;
}

export interface LogPage {
  appSessionId: string;
  entries: LogEntry[];
  nextSequence: number;
  truncated: boolean;
  hasMore: boolean;
}

export type LogListener = (entry: LogEntry) => void;

export class SystemLogRing {
  private readonly capacity: number;
  private entries: LogEntry[] = [];
  private nextSeq = 1;
  private appSessionId: string;
  private readonly listeners = new Set<LogListener>();

  constructor(capacity = 2000, appSessionId = "sim-session-1") {
    this.capacity = capacity;
    this.appSessionId = appSessionId;
  }

  setAppSessionId(sessionId: string): void {
    this.appSessionId = sessionId;
  }

  getAppSessionId(): string {
    return this.appSessionId;
  }

  subscribe(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  write(source: LogSource, level: number, appId: string, message: string, timestampUs: number): LogEntry {
    const trimmed =
      message.length > ABI_CONSTANTS.MICROPIXEL_ABI_MAX_LOG_BYTES
        ? message.slice(0, ABI_CONSTANTS.MICROPIXEL_ABI_MAX_LOG_BYTES)
        : message;
    const entry: LogEntry = {
      sequence: this.nextSeq++,
      timestampUs,
      level,
      source,
      appId,
      message: trimmed,
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    for (const listener of this.listeners) {
      listener(entry);
    }
    return entry;
  }

  hostInfo(message: string, timestampUs = 0): LogEntry {
    return this.write("host", LogLevel.MICROPIXEL_LOG_INFO, "", message, timestampUs);
  }

  hostWarn(message: string, timestampUs = 0): LogEntry {
    return this.write("host", LogLevel.MICROPIXEL_LOG_WARNING, "", message, timestampUs);
  }

  hostError(message: string, timestampUs = 0): LogEntry {
    return this.write("host", LogLevel.MICROPIXEL_LOG_ERROR, "", message, timestampUs);
  }

  read(cursor: LogReadCursor = {}, filter: LogSourceFilter = "all", maxEntries = 200): LogPage {
    const afterSeq =
      cursor.appSessionId && cursor.appSessionId !== this.appSessionId
        ? 0
        : Math.max(0, cursor.afterSequence ?? 0);
    const oldestSeq = this.entries.length > 0 ? this.entries[0].sequence : this.nextSeq;
    const truncated = afterSeq > 0 && afterSeq + 1 < oldestSeq;

    const matching = this.entries.filter((e) => {
      if (e.sequence <= afterSeq) return false;
      if (filter !== "all" && e.source !== filter) return false;
      return true;
    });

    const pageEntries = matching.slice(0, maxEntries);
    const hasMore = matching.length > pageEntries.length;
    const nextSequence =
      pageEntries.length > 0
        ? pageEntries[pageEntries.length - 1].sequence
        : Math.max(afterSeq, this.nextSeq - 1);

    return {
      appSessionId: this.appSessionId,
      entries: pageEntries,
      nextSequence,
      truncated,
      hasMore,
    };
  }

  all(): LogEntry[] {
    return [...this.entries];
  }

  clear(): void {
    this.entries = [];
  }
}
