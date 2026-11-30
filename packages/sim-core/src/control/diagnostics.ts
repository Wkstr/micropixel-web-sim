// SPDX-License-Identifier: Apache-2.0
// Diagnostics, snapshot throttling and ABI trace structures aligned with
// firmware/espressif/main/host/controller/control_types.hpp & runtime_snapshot_policy.hpp.

export interface AppDiagnostic {
  appId: string;
  phase: "validate" | "load" | "launch" | "runtime" | "watchdog" | "exit";
  code: string;
  detail: string;
  exitCode?: number;
}

export type AppLifecycle = "idle" | "running" | "suspended" | "stopped" | "failed";

export interface QuotaSnapshot {
  linearMemoryBytes: number;
  linearMemoryMaxBytes: number;
  kvUsedBytes: number;
  kvMaxBytes: number;
  kvKeyCount: number;
  kvMaxKeys: number;
  textureCount: number;
  textureMaxCount: number;
  watchdogPeakMs: number;
  watchdogLimitMs: number;
}

export interface GraphicsPerfSnapshot {
  fps: number;
  frameCount: number;
  lastFrameUs: number;
  lastDamageCount: number;
  mode: "scene" | "direct_surface" | "none";
  workerBusyPercent?: number;
}

export interface HostSnapshot {
  protocolVersion: 1;
  sessionId: string;
  boardId: string;
  activeAppId: string;
  lifecycle: AppLifecycle;
  generation: number;
  uptimeMs: number;
  lastAppDiagnostic: AppDiagnostic | null;
  quotas: QuotaSnapshot;
  graphics: GraphicsPerfSnapshot;
}

export interface AbiTraceEntry {
  sequence: number;
  timestampUs: number;
  kind: "core" | "service_open" | "service_call" | "service_submit" | "event";
  serviceId: number;
  methodOrEvent: number;
  status: number;
  detail?: string;
}

/** Mirrors RuntimeSnapshotPolicy: publish only when generation changes or refresh interval elapses. */
export class RuntimeSnapshotPolicy {
  private published = false;
  private publishedGeneration = 0;
  private lastPublishedMs = 0;
  private readonly minIntervalMs: number;

  constructor(minIntervalMs = 250) {
    this.minIntervalMs = minIntervalMs;
  }

  shouldPublish(nowMs: number, generation: number, force = false): boolean {
    return (
      force ||
      !this.published ||
      generation !== this.publishedGeneration ||
      nowMs - this.lastPublishedMs >= this.minIntervalMs
    );
  }

  recordPublished(nowMs: number, generation: number): void {
    this.published = true;
    this.publishedGeneration = generation;
    this.lastPublishedMs = nowMs;
  }
}

export class AbiTraceRing {
  private enabled = false;
  private readonly capacity: number;
  private entries: AbiTraceEntry[] = [];
  private seq = 1;

  constructor(capacity = 1000) {
    this.capacity = capacity;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  record(entry: Omit<AbiTraceEntry, "sequence">): void {
    if (!this.enabled) return;
    this.entries.push({ ...entry, sequence: this.seq++ });
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  drain(afterSequence = 0): AbiTraceEntry[] {
    return this.entries.filter((e) => e.sequence > afterSequence);
  }

  clear(): void {
    this.entries = [];
  }
}
