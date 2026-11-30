// SPDX-License-Identifier: Apache-2.0
// Pluggable PeripheralBackend abstraction (Services 6, 20, 21, 22, 23).
// Phase 1 ships VirtualPeripheralBackend; Phase 3 can register HilRpcBackend per ServiceId
// without refactoring the Worker ABI router.

import {
  DeviceCapability,
  DeviceKind,
  GpioCapability,
  GpioEdge,
  GpioMode,
  HapticsCapability,
  PowerSource,
  PowerStateFlag,
  SensorKind,
  SensorPlacement,
  ServiceId,
  Status,
} from "../abi/generated.js";
import type { BoardProfile } from "../boards/index.js";

export interface LogicalDeviceDescriptor {
  deviceId: number;
  parentId: number;
  kind: number;
  capabilities: bigint;
  name: string;
}

export interface SensorDescriptor {
  deviceId: number;
  parentId: number;
  kind: number;
  placement: number;
  valueCount: number;
  minIntervalUs: number;
  maxIntervalUs: number;
}

export interface GpioLineState {
  deviceId: number;
  lineNumber: number;
  capabilities: number;
  maxPwmFrequencyHz: number;
  openedHandle: number;
  mode: number;
  pull: number;
  edge: number;
  value: number;
  pwmDuty: number;
  pwmFrequencyHz: number;
}

export interface PowerStateSnapshot {
  deviceId: number;
  source: number;
  flags: number;
  batteryPercent: number;
}

export interface HapticsStateSnapshot {
  deviceId: number;
  active: boolean;
  strengthPerMille: number;
  remainingMs: number;
}

export interface PeripheralCallbacks {
  onDeviceEvent(added: boolean, deviceId: number, kind: number, generation: number): void;
  onGpioEdge(handle: number, value: number, edge: number): void;
  onHapticsFinished(handle: number): void;
  onHapticsVisual?(strengthPerMille: number, durationMs: number): void;
  onPowerChanged(state: PowerStateSnapshot): void;
}

export interface PeripheralBackend {
  readonly backendName: string;
  listDevices(kindFilter: number): { generation: number; devices: LogicalDeviceDescriptor[] };
  getDeviceInfo(deviceId: number): LogicalDeviceDescriptor | null;

  // Sensors (Service 20)
  hasSensors(): boolean;
  getSensorInfo(deviceId: number): SensorDescriptor | null;
  openSensor(deviceId: number, expectedKind: number): { status: number; handle?: number; kind?: number };
  readSensor(handle: number): { status: number; deviceId?: number; kind?: number; values?: [number, number, number, number] };
  setSensorInterval(handle: number, intervalUs: bigint): number;
  closeSensor(handle: number): number;

  // GPIO (Service 21)
  hasGpio(): boolean;
  getGpioInfo(deviceId: number): GpioLineState | null;
  openGpio(
    deviceId: number,
    mode: number,
    pull: number,
    edge: number,
    initialValue: number,
    pwmFrequencyHz: number,
  ): { status: number; handle?: number };
  readGpio(handle: number): { status: number; value?: number };
  writeGpio(handle: number, value: number): number;
  setGpioPwmDuty(handle: number, duty: number): number;
  closeGpio(handle: number): number;

  // Haptics (Service 22)
  hasHaptics(): boolean;
  getHapticsInfo(deviceId: number): { deviceId: number; capabilities: number; maxDurationMs: number } | null;
  openHaptics(deviceId: number): { status: number; handle?: number };
  playHaptics(handle: number, strengthPerMille: number, durationMs: number, nowUs: bigint): number;
  stopHaptics(handle: number): number;
  closeHaptics(handle: number): number;

  // Power (Service 23)
  hasPower(): boolean;
  getPowerInfo(): PowerStateSnapshot | null;

  /** Called on clock ticks to complete timed haptics or periodic sensor sampling. */
  tick(nowUs: bigint): void;
}

/** Per-Service pluggable router so Phase 3 can swap individual services to HilRpcBackend. */
export class PluggablePeripheralRouter {
  private readonly overrides = new Map<number, PeripheralBackend>();
  constructor(public readonly fallback: PeripheralBackend) {}

  setServiceBackend(serviceId: number, backend: PeripheralBackend | null): void {
    if (backend) {
      this.overrides.set(serviceId, backend);
    } else {
      this.overrides.delete(serviceId);
    }
  }

  forService(serviceId: number): PeripheralBackend {
    return this.overrides.get(serviceId) ?? this.fallback;
  }

  tick(nowUs: bigint): void {
    this.fallback.tick(nowUs);
    const seen = new Set<PeripheralBackend>([this.fallback]);
    for (const backend of this.overrides.values()) {
      if (!seen.has(backend)) {
        seen.add(backend);
        backend.tick(nowUs);
      }
    }
  }
}

export class VirtualPeripheralBackend implements PeripheralBackend {
  readonly backendName = "virtual";
  private readonly devices = new Map<number, LogicalDeviceDescriptor>();
  private readonly sensors = new Map<number, SensorDescriptor>();
  private readonly sensorHandles = new Map<number, { deviceId: number; kind: number; intervalUs: bigint }>();
  private readonly sensorValues = new Map<number, [number, number, number, number]>();
  private readonly gpioLines = new Map<number, GpioLineState>();
  private readonly gpioHandles = new Map<number, number>(); // handle -> deviceId
  private hapticsDeviceId = 0;
  private hapticsHandle = 0;
  private hapticsEndUs = 0n;
  private powerState: PowerStateSnapshot | null = null;
  private generation = 1;
  private nextDeviceId = 1;
  private nextHandle = 1;
  private readonly callbacks?: PeripheralCallbacks;
  private gamepadDeviceId = 0;

  constructor(board: BoardProfile, callbacks?: PeripheralCallbacks) {
    this.callbacks = callbacks;
    this.initFromBoard(board);
  }

  private addDevice(
    kind: number,
    capabilities: bigint,
    name: string,
    parentId = 0,
  ): LogicalDeviceDescriptor {
    const dev: LogicalDeviceDescriptor = {
      deviceId: this.nextDeviceId++,
      parentId,
      kind,
      capabilities,
      name,
    };
    this.devices.set(dev.deviceId, dev);
    return dev;
  }

  private initFromBoard(board: BoardProfile): void {
    if (board.display) {
      this.addDevice(DeviceKind.MICROPIXEL_DEVICE_KIND_DISPLAY, BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_WRITE), "display0");
    }
    if (board.input.maxTouchPoints > 0) {
      this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_TOUCH,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_READ | DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS),
        "touch0",
      );
    }
    if (board.audio.supported) {
      this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_AUDIO_OUTPUT,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_WRITE),
        board.audio.codec ?? "audio0",
      );
    }
    if (board.peripherals.imu === "6dof" || board.peripherals.imu === "accel_only") {
      const acc = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_SENSOR,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_READ | DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS),
        "imu.accel",
      );
      this.sensors.set(acc.deviceId, {
        deviceId: acc.deviceId,
        parentId: 0,
        kind: SensorKind.MICROPIXEL_SENSOR_ACCELERATION,
        placement: SensorPlacement.MICROPIXEL_SENSOR_PLACEMENT_BUILT_IN,
        valueCount: 3,
        minIntervalUs: 10_000,
        maxIntervalUs: 1_000_000,
      });
      this.sensorValues.set(acc.deviceId, [0, 0, 9.80665, 0]);
    }
    if (board.peripherals.imu === "6dof") {
      const gyro = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_SENSOR,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_READ | DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS),
        "imu.gyro",
      );
      this.sensors.set(gyro.deviceId, {
        deviceId: gyro.deviceId,
        parentId: 0,
        kind: SensorKind.MICROPIXEL_SENSOR_ANGULAR_VELOCITY,
        placement: SensorPlacement.MICROPIXEL_SENSOR_PLACEMENT_BUILT_IN,
        valueCount: 3,
        minIntervalUs: 10_000,
        maxIntervalUs: 1_000_000,
      });
      this.sensorValues.set(gyro.deviceId, [0, 0, 0, 0]);
    }
    if (board.peripherals.magnetometer) {
      const mag = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_SENSOR,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_READ | DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS),
        "imu.mag",
      );
      this.sensors.set(mag.deviceId, {
        deviceId: mag.deviceId,
        parentId: 0,
        kind: SensorKind.MICROPIXEL_SENSOR_MAGNETIC_FIELD,
        placement: SensorPlacement.MICROPIXEL_SENSOR_PLACEMENT_BUILT_IN,
        valueCount: 3,
        minIntervalUs: 20_000,
        maxIntervalUs: 1_000_000,
      });
      this.sensorValues.set(mag.deviceId, [25.0, 0.0, -38.0, 0]);
    }
    for (const pin of board.peripherals.gpioPins) {
      const dev = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_GPIO_LINE,
        BigInt(
          DeviceCapability.MICROPIXEL_DEVICE_CAP_READ |
            DeviceCapability.MICROPIXEL_DEVICE_CAP_WRITE |
            DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS,
        ),
        `gpio${pin}`,
      );
      this.gpioLines.set(dev.deviceId, {
        deviceId: dev.deviceId,
        lineNumber: pin,
        capabilities:
          GpioCapability.MICROPIXEL_GPIO_CAP_INPUT |
          GpioCapability.MICROPIXEL_GPIO_CAP_OUTPUT |
          GpioCapability.MICROPIXEL_GPIO_CAP_PULL_UP |
          GpioCapability.MICROPIXEL_GPIO_CAP_PULL_DOWN |
          GpioCapability.MICROPIXEL_GPIO_CAP_EDGE_EVENTS |
          GpioCapability.MICROPIXEL_GPIO_CAP_PWM,
        maxPwmFrequencyHz: 40_000,
        openedHandle: 0,
        mode: GpioMode.MICROPIXEL_GPIO_MODE_INPUT,
        pull: 0,
        edge: 0,
        value: 0,
        pwmDuty: 0,
        pwmFrequencyHz: 0,
      });
    }
    if (board.peripherals.haptics) {
      const hap = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_HAPTICS,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_WRITE | DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS),
        "haptics0",
      );
      this.hapticsDeviceId = hap.deviceId;
    }
    if (board.peripherals.power) {
      const pwr = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_POWER,
        BigInt(DeviceCapability.MICROPIXEL_DEVICE_CAP_READ | DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS),
        "power0",
      );
      this.powerState = {
        deviceId: pwr.deviceId,
        source: PowerSource.MICROPIXEL_POWER_SOURCE_EXTERNAL,
        flags:
          (board.peripherals.battery ? PowerStateFlag.MICROPIXEL_POWER_STATE_HAS_BATTERY : 0) |
          PowerStateFlag.MICROPIXEL_POWER_STATE_EXTERNAL_CONNECTED |
          PowerStateFlag.MICROPIXEL_POWER_STATE_CHARGING,
        batteryPercent: 85,
      };
    }
  }

  // ---- Interactive UI mutators for VirtualBackend ----
  setOrientationAccel(ax: number, ay: number, az: number): void {
    for (const s of this.sensors.values()) {
      if (s.kind === SensorKind.MICROPIXEL_SENSOR_ACCELERATION) {
        this.sensorValues.set(s.deviceId, [ax, ay, az, 0]);
      }
    }
  }

  setSensorValues(kind: number, values: [number, number, number, number]): void {
    for (const s of this.sensors.values()) {
      if (s.kind === kind) {
        this.sensorValues.set(s.deviceId, [...values] as [number, number, number, number]);
      }
    }
  }

  setPowerState(batteryPercent: number, usbConnected: boolean): void {
    if (!this.powerState) return;
    const clamped = Math.max(0, Math.min(100, Math.round(batteryPercent)));
    const hasBattery = (this.powerState.flags & PowerStateFlag.MICROPIXEL_POWER_STATE_HAS_BATTERY) !== 0;
    let flags = hasBattery ? PowerStateFlag.MICROPIXEL_POWER_STATE_HAS_BATTERY : 0;
    if (usbConnected) {
      flags |= PowerStateFlag.MICROPIXEL_POWER_STATE_EXTERNAL_CONNECTED;
      if (hasBattery && clamped < 100) flags |= PowerStateFlag.MICROPIXEL_POWER_STATE_CHARGING;
    } else if (hasBattery) {
      flags |= PowerStateFlag.MICROPIXEL_POWER_STATE_DISCHARGING;
    }
    this.powerState = {
      ...this.powerState,
      source: usbConnected
        ? PowerSource.MICROPIXEL_POWER_SOURCE_EXTERNAL
        : PowerSource.MICROPIXEL_POWER_SOURCE_BATTERY,
      flags,
      batteryPercent: clamped,
    };
    this.callbacks?.onPowerChanged(this.powerState);
  }

  setVirtualGpioInput(lineNumber: number, level: 0 | 1): void {
    for (const line of this.gpioLines.values()) {
      if (line.lineNumber !== lineNumber) continue;
      const prev = line.value;
      line.value = level;
      if (line.openedHandle !== 0 && line.mode === GpioMode.MICROPIXEL_GPIO_MODE_INPUT && prev !== level) {
        const edge = level === 1 ? GpioEdge.MICROPIXEL_GPIO_EDGE_RISING : GpioEdge.MICROPIXEL_GPIO_EDGE_FALLING;
        if (line.edge === GpioEdge.MICROPIXEL_GPIO_EDGE_BOTH || line.edge === edge) {
          this.callbacks?.onGpioEdge(line.openedHandle, level, edge);
        }
      }
    }
  }

  setGamepadConnected(connected: boolean): number {
    if (connected && this.gamepadDeviceId === 0) {
      const dev = this.addDevice(
        DeviceKind.MICROPIXEL_DEVICE_KIND_GAMEPAD,
        BigInt(
          DeviceCapability.MICROPIXEL_DEVICE_CAP_READ |
            DeviceCapability.MICROPIXEL_DEVICE_CAP_EVENTS |
            DeviceCapability.MICROPIXEL_DEVICE_CAP_HOTPLUGGABLE,
        ),
        "gamepad0",
      );
      this.gamepadDeviceId = dev.deviceId;
      this.generation++;
      this.callbacks?.onDeviceEvent(true, dev.deviceId, dev.kind, this.generation);
    } else if (!connected && this.gamepadDeviceId !== 0) {
      const id = this.gamepadDeviceId;
      this.devices.delete(id);
      this.gamepadDeviceId = 0;
      this.generation++;
      this.callbacks?.onDeviceEvent(false, id, DeviceKind.MICROPIXEL_DEVICE_KIND_GAMEPAD, this.generation);
    }
    return this.gamepadDeviceId;
  }

  getGpioSnapshot(): GpioLineState[] {
    return [...this.gpioLines.values()];
  }

  // ---- PeripheralBackend contract ----
  listDevices(kindFilter: number): { generation: number; devices: LogicalDeviceDescriptor[] } {
    const all = [...this.devices.values()];
    const filtered =
      kindFilter === DeviceKind.MICROPIXEL_DEVICE_KIND_ANY
        ? all
        : all.filter((d) => d.kind === kindFilter);
    return { generation: this.generation, devices: filtered };
  }

  getDeviceInfo(deviceId: number): LogicalDeviceDescriptor | null {
    return this.devices.get(deviceId) ?? null;
  }

  hasSensors(): boolean {
    return this.sensors.size > 0;
  }

  getSensorInfo(deviceId: number): SensorDescriptor | null {
    return this.sensors.get(deviceId) ?? null;
  }

  openSensor(deviceId: number, expectedKind: number): { status: number; handle?: number; kind?: number } {
    const info = this.sensors.get(deviceId);
    if (!info) return { status: Status.MICROPIXEL_STATUS_NOT_FOUND };
    if (expectedKind !== 0 && info.kind !== expectedKind) {
      return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    }
    const handle = this.nextHandle++;
    this.sensorHandles.set(handle, { deviceId, kind: info.kind, intervalUs: 0n });
    return { status: Status.MICROPIXEL_STATUS_OK, handle, kind: info.kind };
  }

  readSensor(handle: number): {
    status: number;
    deviceId?: number;
    kind?: number;
    values?: [number, number, number, number];
  } {
    const entry = this.sensorHandles.get(handle);
    if (!entry) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    const vals = this.sensorValues.get(entry.deviceId) ?? [0, 0, 0, 0];
    return { status: Status.MICROPIXEL_STATUS_OK, deviceId: entry.deviceId, kind: entry.kind, values: vals };
  }

  setSensorInterval(handle: number, intervalUs: bigint): number {
    const entry = this.sensorHandles.get(handle);
    if (!entry) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    entry.intervalUs = intervalUs;
    return Status.MICROPIXEL_STATUS_OK;
  }

  closeSensor(handle: number): number {
    return this.sensorHandles.delete(handle)
      ? Status.MICROPIXEL_STATUS_OK
      : Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
  }

  hasGpio(): boolean {
    return this.gpioLines.size > 0;
  }

  getGpioInfo(deviceId: number): GpioLineState | null {
    return this.gpioLines.get(deviceId) ?? null;
  }

  openGpio(
    deviceId: number,
    mode: number,
    pull: number,
    edge: number,
    initialValue: number,
    pwmFrequencyHz: number,
  ): { status: number; handle?: number } {
    const line = this.gpioLines.get(deviceId);
    if (!line) return { status: Status.MICROPIXEL_STATUS_NOT_FOUND };
    if (line.openedHandle !== 0) return { status: Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED };
    const handle = this.nextHandle++;
    line.openedHandle = handle;
    line.mode = mode;
    line.pull = pull;
    line.edge = edge;
    line.value = initialValue ? 1 : 0;
    line.pwmFrequencyHz = pwmFrequencyHz;
    line.pwmDuty = 0;
    this.gpioHandles.set(handle, deviceId);
    return { status: Status.MICROPIXEL_STATUS_OK, handle };
  }

  readGpio(handle: number): { status: number; value?: number } {
    const deviceId = this.gpioHandles.get(handle);
    if (deviceId === undefined) return { status: Status.MICROPIXEL_STATUS_INVALID_ARGUMENT };
    const line = this.gpioLines.get(deviceId)!;
    return { status: Status.MICROPIXEL_STATUS_OK, value: line.value };
  }

  writeGpio(handle: number, value: number): number {
    const deviceId = this.gpioHandles.get(handle);
    if (deviceId === undefined) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    const line = this.gpioLines.get(deviceId)!;
    if (line.mode !== GpioMode.MICROPIXEL_GPIO_MODE_OUTPUT) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    line.value = value ? 1 : 0;
    return Status.MICROPIXEL_STATUS_OK;
  }

  setGpioPwmDuty(handle: number, duty: number): number {
    const deviceId = this.gpioHandles.get(handle);
    if (deviceId === undefined) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    const line = this.gpioLines.get(deviceId)!;
    if (line.mode !== GpioMode.MICROPIXEL_GPIO_MODE_PWM) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    line.pwmDuty = Math.max(0, Math.min(1000, duty));
    return Status.MICROPIXEL_STATUS_OK;
  }

  closeGpio(handle: number): number {
    const deviceId = this.gpioHandles.get(handle);
    if (deviceId === undefined) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    this.gpioHandles.delete(handle);
    const line = this.gpioLines.get(deviceId);
    if (line) line.openedHandle = 0;
    return Status.MICROPIXEL_STATUS_OK;
  }

  hasHaptics(): boolean {
    return this.hapticsDeviceId !== 0;
  }

  getHapticsInfo(deviceId: number): { deviceId: number; capabilities: number; maxDurationMs: number } | null {
    if (this.hapticsDeviceId === 0 || deviceId !== this.hapticsDeviceId) return null;
    return {
      deviceId: this.hapticsDeviceId,
      capabilities: HapticsCapability.MICROPIXEL_HAPTICS_CAP_VARIABLE_STRENGTH,
      maxDurationMs: 5000,
    };
  }

  openHaptics(deviceId: number): { status: number; handle?: number } {
    if (this.hapticsDeviceId === 0 || deviceId !== this.hapticsDeviceId) {
      return { status: Status.MICROPIXEL_STATUS_NOT_FOUND };
    }
    if (this.hapticsHandle !== 0) return { status: Status.MICROPIXEL_STATUS_RESOURCE_EXHAUSTED };
    this.hapticsHandle = this.nextHandle++;
    return { status: Status.MICROPIXEL_STATUS_OK, handle: this.hapticsHandle };
  }

  playHaptics(handle: number, strengthPerMille: number, durationMs: number, nowUs: bigint): number {
    if (handle === 0 || handle !== this.hapticsHandle) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    if (strengthPerMille > 1000 || durationMs === 0 || durationMs > 5000) {
      return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    }
    this.hapticsEndUs = nowUs + BigInt(durationMs) * 1000n;
    this.callbacks?.onHapticsVisual?.(strengthPerMille, durationMs);
    return Status.MICROPIXEL_STATUS_OK;
  }

  stopHaptics(handle: number): number {
    if (handle === 0 || handle !== this.hapticsHandle) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    this.hapticsEndUs = 0n;
    return Status.MICROPIXEL_STATUS_OK;
  }

  closeHaptics(handle: number): number {
    if (handle === 0 || handle !== this.hapticsHandle) return Status.MICROPIXEL_STATUS_INVALID_ARGUMENT;
    this.hapticsHandle = 0;
    this.hapticsEndUs = 0n;
    return Status.MICROPIXEL_STATUS_OK;
  }

  hasPower(): boolean {
    return this.powerState !== null;
  }

  getPowerInfo(): PowerStateSnapshot | null {
    return this.powerState ? { ...this.powerState } : null;
  }

  tick(nowUs: bigint): void {
    if (this.hapticsHandle !== 0 && this.hapticsEndUs > 0n && nowUs >= this.hapticsEndUs) {
      this.hapticsEndUs = 0n;
      this.callbacks?.onHapticsFinished(this.hapticsHandle);
    }
  }
}

export { ServiceId };
