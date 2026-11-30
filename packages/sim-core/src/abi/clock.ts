// SPDX-License-Identifier: Apache-2.0
// Monotonic microsecond app clock with Suspend freeze (suspendedTotalUs) and deterministic ManualClock mode.

export interface RawClockSource {
  nowUs(): bigint;
}

export class SystemClockSource implements RawClockSource {
  nowUs(): bigint {
    if (typeof performance !== "undefined" && typeof performance.now === "function") {
      return BigInt(Math.floor(performance.now() * 1000));
    }
    return BigInt(Date.now()) * 1000n;
  }
}

export class ManualClockSource implements RawClockSource {
  private currentUs = 0n;

  nowUs(): bigint {
    return this.currentUs;
  }

  advanceUs(deltaUs: bigint): void {
    if (deltaUs > 0n) {
      this.currentUs += deltaUs;
    }
  }

  advanceMs(deltaMs: number): void {
    this.advanceUs(BigInt(Math.max(0, Math.floor(deltaMs * 1000))));
  }
}

export class AppClock {
  private readonly source: RawClockSource;
  private startUs: bigint;
  private suspendedTotalUs = 0n;
  private suspendedAtUs: bigint | null = null;

  constructor(source: RawClockSource = new SystemClockSource()) {
    this.source = source;
    this.startUs = source.nowUs();
  }

  reset(): void {
    this.startUs = this.source.nowUs();
    this.suspendedTotalUs = 0n;
    this.suspendedAtUs = null;
  }

  isSuspended(): boolean {
    return this.suspendedAtUs !== null;
  }

  suspend(): void {
    if (this.suspendedAtUs === null) {
      this.suspendedAtUs = this.source.nowUs();
    }
  }

  resume(): void {
    if (this.suspendedAtUs !== null) {
      const now = this.source.nowUs();
      if (now > this.suspendedAtUs) {
        this.suspendedTotalUs += now - this.suspendedAtUs;
      }
      this.suspendedAtUs = null;
    }
  }

  nowUs(): bigint {
    const raw = this.suspendedAtUs ?? this.source.nowUs();
    const elapsed = raw - this.startUs - this.suspendedTotalUs;
    return elapsed > 0n ? elapsed : 0n;
  }

  getRawSource(): RawClockSource {
    return this.source;
  }
}
