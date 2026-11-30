// SPDX-License-Identifier: Apache-2.0
// WaitChannel abstraction supporting:
// 1) SharedArrayBuffer + Atomics.wait (primary browser Worker path, COOP/COEP)
// 2) WebAssembly JSPI async suspension (automatic fallback for non-COOP/COEP iframes)
// 3) Synchronous deterministic headless clock stepping (Node.js CI)

export const SAB_SIGNAL_INDEX = 0;       // Incremented on incoming message/event
export const SAB_STATE_INDEX = 1;        // 0=IDLE, 1=RUNNING, 2=WAITING, 3=STOPPING
export const SAB_HEARTBEAT_INDEX = 2;    // Monotonic heartbeat counter updated by Worker
export const SAB_RUN_EPOCH_MS_LO = 3;    // Epoch ms when Guest entered RUNNING state (low 32)
export const SAB_RUN_EPOCH_MS_HI = 4;    // High 32 bits
export const SAB_HEADER_INTS = 8;

export const WORKER_STATE_IDLE = 0;
export const WORKER_STATE_RUNNING = 1;
export const WORKER_STATE_WAITING = 2;
export const WORKER_STATE_STOPPING = 3;

export interface WaitChannel {
  readonly mode: "sab" | "jspi" | "headless";
  /** Called before entering blocking wait; returns true if woken early, false on timeout. */
  wait(timeoutUs: bigint): boolean | Promise<boolean>;
  /** Mark execution entering/leaving an ABI checkpoint (pauses/resumes watchdog). */
  enterBlocking(): void;
  leaveBlocking(): void;
  /** Record a live ABI checkpoint so watchdog resets its continuous-execution budget. */
  checkpoint(): void;
  /** Mark execution idle (before start or after exit/trap). */
  setIdle(): void;
  /** Drain any queued external messages/events from the host side into the runtime. */
  pollExternal(): void;
}

export class SabWaitChannel implements WaitChannel {
  readonly mode = "sab" as const;
  private readonly view: Int32Array;
  private readonly onPoll: () => void;

  constructor(sab: SharedArrayBuffer, onPoll: () => void) {
    this.view = new Int32Array(sab, 0, SAB_HEADER_INTS);
    this.onPoll = onPoll;
  }

  enterBlocking(): void {
    Atomics.store(this.view, SAB_STATE_INDEX, WORKER_STATE_WAITING);
    Atomics.add(this.view, SAB_HEARTBEAT_INDEX, 1);
  }

  leaveBlocking(): void {
    const nowMs = Math.floor(Date.now());
    Atomics.store(this.view, SAB_RUN_EPOCH_MS_LO, nowMs | 0);
    Atomics.store(this.view, SAB_RUN_EPOCH_MS_HI, Math.floor(nowMs / 0x100000000) | 0);
    Atomics.store(this.view, SAB_STATE_INDEX, WORKER_STATE_RUNNING);
    Atomics.add(this.view, SAB_HEARTBEAT_INDEX, 1);
  }

  checkpoint(): void {
    Atomics.add(this.view, SAB_HEARTBEAT_INDEX, 1);
  }

  setIdle(): void {
    Atomics.store(this.view, SAB_STATE_INDEX, WORKER_STATE_IDLE);
    Atomics.add(this.view, SAB_HEARTBEAT_INDEX, 1);
  }

  pollExternal(): void {
    this.onPoll();
  }

  wait(timeoutUs: bigint): boolean {
    const seen = Atomics.load(this.view, SAB_SIGNAL_INDEX);
    this.onPoll();
    if (Atomics.load(this.view, SAB_SIGNAL_INDEX) !== seen) {
      return true;
    }
    this.enterBlocking();
    try {
      const timeoutMs =
        timeoutUs === 0xffffffffffffffffn
          ? Infinity
          : Math.max(0, Number(timeoutUs / 1000n));
      // Wake periodically every 50ms when waiting indefinitely to keep heartbeat alive
      const sliceMs = timeoutMs === Infinity ? 50 : Math.min(timeoutMs, 50);
      const res = Atomics.wait(this.view, SAB_SIGNAL_INDEX, seen, sliceMs);
      this.onPoll();
      return res !== "timed-out";
    } finally {
      this.leaveBlocking();
    }
  }
}

export class JspiWaitChannel implements WaitChannel {
  readonly mode = "jspi" as const;
  private resolver: (() => void) | null = null;
  private pendingWake = false;
  private lastCheckpointPostMs = 0;
  private readonly onPoll: () => void;
  private readonly onStateChange?: (state: number) => void;

  constructor(onPoll: () => void, onStateChange?: (state: number) => void) {
    this.onPoll = onPoll;
    this.onStateChange = onStateChange;
  }

  notify(): void {
    this.pendingWake = true;
    if (this.resolver) {
      const r = this.resolver;
      this.resolver = null;
      r();
    }
  }

  enterBlocking(): void {
    this.onStateChange?.(WORKER_STATE_WAITING);
  }

  leaveBlocking(): void {
    this.lastCheckpointPostMs = performance.now();
    this.onStateChange?.(WORKER_STATE_RUNNING);
  }

  checkpoint(): void {
    const now = performance.now();
    if (now - this.lastCheckpointPostMs >= 250) {
      this.lastCheckpointPostMs = now;
      this.onStateChange?.(WORKER_STATE_RUNNING);
    }
  }

  setIdle(): void {
    this.onStateChange?.(WORKER_STATE_IDLE);
  }

  pollExternal(): void {
    this.onPoll();
  }

  async wait(timeoutUs: bigint): Promise<boolean> {
    this.onPoll();
    if (this.pendingWake) {
      this.pendingWake = false;
      return true;
    }
    this.enterBlocking();
    try {
      const timeoutMs =
        timeoutUs === 0xffffffffffffffffn
          ? 50
          : Math.max(0, Math.min(Number(timeoutUs / 1000n), 50));
      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.resolver = null;
          this.onPoll();
          resolve(false);
        }, timeoutMs);
        this.resolver = () => {
          clearTimeout(timer);
          this.pendingWake = false;
          this.onPoll();
          resolve(true);
        };
      });
    } finally {
      this.leaveBlocking();
    }
  }
}

export class HeadlessWaitChannel implements WaitChannel {
  readonly mode = "headless" as const;
  private readonly stepFn: (timeoutUs: bigint) => boolean;
  private readonly pollFn?: () => void;

  constructor(stepFn: (timeoutUs: bigint) => boolean, pollFn?: () => void) {
    this.stepFn = stepFn;
    this.pollFn = pollFn;
  }

  enterBlocking(): void {}
  leaveBlocking(): void {}
  checkpoint(): void {}
  setIdle(): void {}
  pollExternal(): void {
    this.pollFn?.();
  }

  wait(timeoutUs: bigint): boolean {
    return this.stepFn(timeoutUs);
  }
}

export function supportsWasmJspi(): boolean {
  const wa = WebAssembly as unknown as Record<string, unknown>;
  return typeof wa.Suspending === "function" && typeof wa.promising === "function";
}
