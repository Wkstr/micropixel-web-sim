// SPDX-License-Identifier: Apache-2.0
// Deterministic Scenario Runner compatible with MicroPixel Remote Console's `input.sequence`
// JSON `operations` format (touch / key / screenshot), extended with virtual-clock stepping,
// peripheral injection, log regex assertions and golden-frame SHA-256 verification.

import { KeyCode, KeyPhase, SensorKind, TouchPhase } from "../abi/generated.js";
import { ManualClockSource } from "../abi/clock.js";
import type { MicroPixelHost } from "../abi/host.js";

export type ScenarioOperation =
  | {
      type: "touch";
      phase: "down" | "move" | "up" | "cancel";
      id?: number;
      x: number;
      y: number;
      pressurePerMille?: number;
      delayMs?: number;
    }
  | {
      type: "key";
      code: string;
      phase: "down" | "up" | "repeat" | "cancel";
      repeatCount?: number;
      delayMs?: number;
    }
  | {
      type: "screenshot";
      id: string;
      delayMs?: number;
      expectedSha256?: string;
    }
  | {
      type: "wait";
      delayMs: number;
    }
  | {
      type: "sensor";
      kind: "accel" | "gyro" | "mag";
      values: [number, number, number];
      delayMs?: number;
    }
  | {
      type: "power";
      batteryPercent: number;
      usbConnected: boolean;
      delayMs?: number;
    }
  | {
      type: "suspend" | "resume" | "stop";
      delayMs?: number;
    }
  | {
      type: "assertLog";
      pattern: string;
      source?: "all" | "host" | "app";
      delayMs?: number;
    };

export interface ScenarioSpec {
  name?: string;
  board?: string;
  locale?: string;
  launchArguments?: string[];
  deterministicSeed?: number;
  maxSteps?: number;
  operations: ScenarioOperation[];
  expectExitCode?: number | null;
  expectMinFrames?: number;
}

export interface CapturedFrameArtifact {
  id: string;
  width: number;
  height: number;
  rgba: Uint8Array;
  sha256: string;
}

export interface ScenarioVerdict {
  passed: boolean;
  scenarioName: string;
  boardId: string;
  appId: string;
  exitCode: number | null;
  frameCount: number;
  failures: string[];
  captures: Array<{ id: string; width: number; height: number; sha256: string }>;
  logCount: number;
}

const TOUCH_PHASE_MAP: Record<string, number> = {
  down: TouchPhase.MICROPIXEL_TOUCH_DOWN,
  move: TouchPhase.MICROPIXEL_TOUCH_MOVE,
  up: TouchPhase.MICROPIXEL_TOUCH_UP,
  cancel: TouchPhase.MICROPIXEL_TOUCH_CANCEL,
};

const KEY_PHASE_MAP: Record<string, number> = {
  down: KeyPhase.MICROPIXEL_KEY_DOWN_PHASE,
  up: KeyPhase.MICROPIXEL_KEY_UP_PHASE,
  repeat: KeyPhase.MICROPIXEL_KEY_REPEAT_PHASE,
  cancel: KeyPhase.MICROPIXEL_KEY_CANCEL_PHASE,
};

const KEY_CODE_MAP: Record<string, number> = {
  up: KeyCode.MICROPIXEL_KEY_UP,
  down: KeyCode.MICROPIXEL_KEY_DOWN,
  left: KeyCode.MICROPIXEL_KEY_LEFT,
  right: KeyCode.MICROPIXEL_KEY_RIGHT,
  confirm: KeyCode.MICROPIXEL_KEY_CONFIRM,
  back: KeyCode.MICROPIXEL_KEY_BACK,
  menu: KeyCode.MICROPIXEL_KEY_MENU,
  gamepad_south: KeyCode.MICROPIXEL_KEY_GAMEPAD_SOUTH,
  gamepad_east: KeyCode.MICROPIXEL_KEY_GAMEPAD_EAST,
  gamepad_west: KeyCode.MICROPIXEL_KEY_GAMEPAD_WEST,
  gamepad_north: KeyCode.MICROPIXEL_KEY_GAMEPAD_NORTH,
};

export function parseTouchPhase(name: string): number {
  const v = TOUCH_PHASE_MAP[name.toLowerCase()];
  if (v === undefined) throw new Error(`Unknown touch phase: ${name}`);
  return v;
}

export function parseKeyCode(name: string): number {
  const v = KEY_CODE_MAP[name.toLowerCase()];
  if (v === undefined) throw new Error(`Unknown key code: ${name}`);
  return v;
}

export function parseKeyPhase(name: string): number {
  const v = KEY_PHASE_MAP[name.toLowerCase()];
  if (v === undefined) throw new Error(`Unknown key phase: ${name}`);
  return v;
}

export type Sha256Fn = (data: Uint8Array) => string;

/** Stateful scheduler invoked by HeadlessWaitChannel whenever Guest blocks in event_wait. */
export class ScenarioDriver {
  private readonly spec: ScenarioSpec;
  private readonly clock: ManualClockSource;
  private readonly sha256: Sha256Fn;
  private opIndex = 0;
  private nextOpAtUs = 0n;
  private steps = 0;
  private readonly maxSteps: number;
  public readonly captures: CapturedFrameArtifact[] = [];
  public readonly failures: string[] = [];

  constructor(spec: ScenarioSpec, clock: ManualClockSource, sha256: Sha256Fn) {
    this.spec = spec;
    this.clock = clock;
    this.sha256 = sha256;
    this.maxSteps = spec.maxSteps ?? 2000;
    if (spec.operations.length > 0) {
      this.nextOpAtUs = BigInt(Math.max(0, spec.operations[0].delayMs ?? 0)) * 1000n;
    }
  }

  /** Called on every event_wait (even when an event like SURFACE_RELEASED is already queued). */
  poll(host: MicroPixelHost): void {
    if (++this.steps > this.maxSteps) {
      host.requestStop();
      return;
    }
    const now = this.clock.nowUs();
    if (this.opIndex < this.spec.operations.length && now >= this.nextOpAtUs) {
      const op = this.spec.operations[this.opIndex++];
      this.applyOperation(host, op);
      if (this.opIndex < this.spec.operations.length) {
        this.nextOpAtUs = this.clock.nowUs() + BigInt(Math.max(0, this.spec.operations[this.opIndex].delayMs ?? 0)) * 1000n;
      }
    }
  }

  /** Called by HeadlessWaitChannel.wait(timeoutUs) each time Guest waits for an event. */
  step(host: MicroPixelHost, timeoutUs: bigint): boolean {
    if (++this.steps > this.maxSteps) {
      host.requestStop();
      return true;
    }

    const now = this.clock.nowUs();
    // Execute all operations due at or before current time
    if (this.opIndex < this.spec.operations.length && now >= this.nextOpAtUs) {
      const op = this.spec.operations[this.opIndex++];
      this.applyOperation(host, op);
      if (this.opIndex < this.spec.operations.length) {
        this.nextOpAtUs = this.clock.nowUs() + BigInt(Math.max(0, this.spec.operations[this.opIndex].delayMs ?? 0)) * 1000n;
      }
      return true;
    }

    // Advance virtual clock to whichever comes first: next timer, next scenario op, or event_wait timeout
    const nextTimer = host.pumpTimers();
    if (host.events.length > 0) return true;

    let advanceUs: bigint | null = null;
    if (nextTimer !== null) advanceUs = nextTimer;
    if (this.opIndex < this.spec.operations.length) {
      const toOp = this.nextOpAtUs > now ? this.nextOpAtUs - now : 0n;
      if (advanceUs === null || toOp < advanceUs) advanceUs = toOp;
    }
    if (timeoutUs !== 0xffffffffffffffffn) {
      if (advanceUs === null || timeoutUs < advanceUs) advanceUs = timeoutUs;
    }

    if (advanceUs === null) {
      // All operations completed and no pending timers -> stop Guest cleanly
      host.requestStop();
      return true;
    }

    const stepDelta = advanceUs > 0n ? advanceUs : 1000n;
    this.clock.advanceUs(stepDelta);

    // Trigger op if we reached it
    if (this.opIndex < this.spec.operations.length && this.clock.nowUs() >= this.nextOpAtUs) {
      const op = this.spec.operations[this.opIndex++];
      this.applyOperation(host, op);
      if (this.opIndex < this.spec.operations.length) {
        this.nextOpAtUs = this.clock.nowUs() + BigInt(Math.max(0, this.spec.operations[this.opIndex].delayMs ?? 0)) * 1000n;
      }
    }
    host.pumpTimers();
    return true;
  }

  private applyOperation(host: MicroPixelHost, op: ScenarioOperation): void {
    switch (op.type) {
      case "touch":
        host.injectTouch(parseTouchPhase(op.phase), op.id ?? 0, op.x, op.y, op.pressurePerMille ?? 0);
        break;
      case "key":
        host.injectKey(parseKeyCode(op.code), parseKeyPhase(op.phase), op.repeatCount ?? 0);
        break;
      case "screenshot": {
        const rgba = host.core.copyFullRgba();
        if (!rgba) {
          this.failures.push(`Screenshot '${op.id}' failed: no display framebuffer`);
          return;
        }
        const hash = this.sha256(rgba);
        this.captures.push({
          id: op.id,
          width: host.core.width,
          height: host.core.height,
          rgba,
          sha256: hash,
        });
        if (op.expectedSha256 && op.expectedSha256 !== hash) {
          this.failures.push(`Screenshot '${op.id}' hash mismatch: expected ${op.expectedSha256}, got ${hash}`);
        }
        break;
      }
      case "wait":
        break;
      case "sensor": {
        const kind =
          op.kind === "accel"
            ? SensorKind.MICROPIXEL_SENSOR_ACCELERATION
            : op.kind === "gyro"
              ? SensorKind.MICROPIXEL_SENSOR_ANGULAR_VELOCITY
              : SensorKind.MICROPIXEL_SENSOR_MAGNETIC_FIELD;
        host.virtualPeripherals.setSensorValues(kind, [op.values[0], op.values[1], op.values[2], 0]);
        break;
      }
      case "power":
        host.virtualPeripherals.setPowerState(op.batteryPercent, op.usbConnected);
        break;
      case "suspend":
        host.suspend();
        break;
      case "resume":
        host.resume();
        break;
      case "stop":
        host.requestStop();
        break;
      case "assertLog": {
        const re = new RegExp(op.pattern);
        const matched = host.logs
          .all()
          .some((e) => (op.source === undefined || op.source === "all" || e.source === op.source) && re.test(e.message));
        if (!matched) {
          this.failures.push(`Expected log matching /${op.pattern}/ not found`);
        }
        break;
      }
    }
  }
}
