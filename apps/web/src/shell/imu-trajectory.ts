// SPDX-License-Identifier: Apache-2.0
// 3D IMU orientation kinematics (W3C DeviceOrientation α/β/γ <-> MicroPixel right-handed device frame)
// & CSV/JSON sensor trajectory parser for Seeed reTerminal D1001 (LSM6DS3TR-C 6-axis).
//
// MicroPixel D1001 right-handed device frame (firmware/espressif/main/platform/boards/reterminal-d1001/inertial_axis.hpp):
//   +X = screen right
//   +Y = screen up
//   +Z = out of screen toward viewer
//
// Accelerometer reports specific force (skyward reaction vector opposing gravity, m/s^2):
//   Display up (flat, α=0 β=0 γ=0):       ( 0,      0,     +9.81 )
//   Display down (α=0 β=180 γ=0):         ( 0,      0,     -9.81 )
//   Portrait upright (α=0 β=90 γ=0):      ( 0,     +9.81,   0    )
//   Portrait upside down (α=180 β=-90):   ( 0,     -9.81,   0    )
//   Landscape left (α=90 β=0 γ=-90):      (+9.81,   0,      0    )
//   Landscape right (α=270 β=0 γ=90):     (-9.81,   0,      0    )

export interface ImuSample {
  timeMs: number;
  accel: [number, number, number];
  gyro?: [number, number, number];
}

export interface OrientationEuler {
  alpha: number; // Z yaw, [0, 360) deg
  beta: number; // X pitch, [-180, 180] deg
  gamma: number; // Y roll, [-90, 90] deg
}

export interface OrientationPreset {
  id: string;
  label: string;
  alpha: number;
  beta: number;
  gamma: number;
}

/** Row-major 3x3 device-to-world rotation matrix R = Rz(alpha) * Rx(beta) * Ry(gamma). */
export type Mat3 = [number, number, number, number, number, number, number, number, number];

export const GRAVITY = 9.80665;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MAX_GYRO_RAD_S = 250 * DEG2RAD; // LSM6DS3TR-C default ±250 dps range

export const ORIENTATION_PRESETS: readonly OrientationPreset[] = [
  { id: "display-up", label: "Display up (Flat)", alpha: 0, beta: 0, gamma: 0 },
  { id: "portrait", label: "Portrait", alpha: 0, beta: 90, gamma: 0 },
  { id: "portrait-upside-down", label: "Portrait upside down", alpha: 180, beta: -90, gamma: 0 },
  { id: "landscape-left", label: "Landscape left", alpha: 90, beta: 0, gamma: -90 },
  { id: "landscape-right", label: "Landscape right", alpha: 270, beta: 0, gamma: 90 },
  { id: "display-down", label: "Display down", alpha: 0, beta: 180, gamma: 0 },
] as const;

function mulMat3(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function orthonormalizeMat3(m: Mat3): Mat3 {
  // Gram-Schmidt on columns to eliminate floating-point drift during interactive 3D dragging.
  let c0x = m[0], c0y = m[3], c0z = m[6];
  const n0 = Math.hypot(c0x, c0y, c0z) || 1;
  c0x /= n0; c0y /= n0; c0z /= n0;

  let c1x = m[1], c1y = m[4], c1z = m[7];
  const d01 = c0x * c1x + c0y * c1y + c0z * c1z;
  c1x -= d01 * c0x; c1y -= d01 * c0y; c1z -= d01 * c0z;
  const n1 = Math.hypot(c1x, c1y, c1z) || 1;
  c1x /= n1; c1y /= n1; c1z /= n1;

  // Right-handed cross product c2 = c0 x c1
  const c2x = c0y * c1z - c0z * c1y;
  const c2y = c0z * c1x - c0x * c1z;
  const c2z = c0x * c1y - c0y * c1x;

  return [c0x, c1x, c2x, c0y, c1y, c2y, c0z, c1z, c2z];
}

/** Build device-to-world rotation matrix R = Rz(alpha) * Rx(beta) * Ry(gamma). */
export function eulerToMatrix(alphaDeg: number, betaDeg: number, gammaDeg: number): Mat3 {
  const a = alphaDeg * DEG2RAD;
  const b = betaDeg * DEG2RAD;
  const g = gammaDeg * DEG2RAD;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);

  return [
    ca * cg - sa * sb * sg,
    -sa * cb,
    ca * sg + sa * sb * cg,
    sa * cg + ca * sb * sg,
    ca * cb,
    sa * sg - ca * sb * cg,
    -cb * sg,
    sb,
    cb * cg,
  ];
}

function normalizeDeg360(deg: number): number {
  let v = deg % 360;
  if (v < 0) v += 360;
  if (Math.abs(v - 360) < 1e-6 || Math.abs(v) < 1e-6) return 0;
  return v;
}

function cleanZero(v: number): number {
  return Math.abs(v) < 1e-6 ? 0 : v;
}

/** Decompose device-to-world matrix R into canonical W3C DeviceOrientation (α, β, γ) degrees. */
export function matrixToEuler(r: Mat3): OrientationEuler {
  const r00 = r[0], r01 = r[1];
  const r10 = r[3], r11 = r[4];
  const r20 = r[6], r21 = r[7], r22 = r[8];

  const cosBetaMag = Math.hypot(r20, r22);
  if (cosBetaMag < 1e-5) {
    // Gimbal lock at β = ±90° (Portrait / Portrait upside down)
    const beta = r21 >= 0 ? 90 : -90;
    const alpha = normalizeDeg360(Math.atan2(r10, r00) * RAD2DEG);
    return { alpha, beta, gamma: 0 };
  }

  // Canonical W3C ranges: γ ∈ [-90°, 90°] (cos γ >= 0), β ∈ [-180°, 180°], α ∈ [0°, 360°)
  if (r22 >= 0) {
    const beta = Math.atan2(r21, cosBetaMag) * RAD2DEG;
    const alpha = normalizeDeg360(Math.atan2(-r01, r11) * RAD2DEG);
    const gamma = Math.atan2(-r20, r22) * RAD2DEG;
    return { alpha, beta: cleanZero(beta), gamma: cleanZero(gamma) };
  } else {
    const beta = Math.atan2(r21, -cosBetaMag) * RAD2DEG;
    const alpha = normalizeDeg360(Math.atan2(r01, -r11) * RAD2DEG);
    const gamma = Math.atan2(r20, -r22) * RAD2DEG;
    return { alpha, beta: cleanZero(beta), gamma: cleanZero(gamma) };
  }
}

/** Compute MicroPixel device-frame accelerometer specific force (m/s^2): a = g * R^T * [0, 0, 1]. */
export function matrixToAccel(r: Mat3): [number, number, number] {
  return [cleanZero(GRAVITY * r[6]), cleanZero(GRAVITY * r[7]), cleanZero(GRAVITY * r[8])];
}

/** Compute MicroPixel device-frame accelerometer specific force (m/s^2) from W3C (α, β, γ) degrees. */
export function eulerToAccel(alphaDeg: number, betaDeg: number, gammaDeg: number): [number, number, number] {
  return matrixToAccel(eulerToMatrix(alphaDeg, betaDeg, gammaDeg));
}

/** Convenience wrapper from pitch (β) & roll (γ) degrees (with α=0) in MicroPixel right-handed frame. */
export function attitudeToAccel(pitchDeg: number, rollDeg: number): [number, number, number] {
  return eulerToAccel(0, pitchDeg, rollDeg);
}

/**
 * Invert an arbitrary specific-force vector (ax, ay, az) into matching (α=0, β, γ) degrees
 * so the 3D device visualization reflects the direction of raw acceleration sliders.
 * Returns null if |a| is near zero (free-fall).
 */
export function accelToEuler(ax: number, ay: number, az: number): OrientationEuler | null {
  const mag = Math.hypot(ax, ay, az);
  if (mag < 1e-3) return null;
  const ux = ax / mag;
  const uy = ay / mag;
  const uz = az / mag;
  const xz = Math.hypot(ux, uz);
  if (xz < 1e-5) {
    return { alpha: 0, beta: uy >= 0 ? 90 : -90, gamma: 0 };
  }
  if (uz >= 0) {
    const beta = Math.atan2(uy, xz) * RAD2DEG;
    const gamma = Math.atan2(-ux, uz) * RAD2DEG;
    return { alpha: 0, beta: cleanZero(beta), gamma: cleanZero(gamma) };
  }
  const beta = Math.atan2(uy, -xz) * RAD2DEG;
  const gamma = Math.atan2(ux, -uz) * RAD2DEG;
  return { alpha: 0, beta: cleanZero(beta), gamma: cleanZero(gamma) };
}

/** Compute right-handed device-frame angular velocity (rad/s) from R_prev -> R_next over dtSec. */
export function relativeGyro(prevR: Mat3, nextR: Mat3, dtSec: number): [number, number, number] {
  if (!(dtSec > 1e-4)) return [0, 0, 0];
  // dR = prevR^T * nextR
  const d00 = prevR[0] * nextR[0] + prevR[3] * nextR[3] + prevR[6] * nextR[6];
  const d01 = prevR[0] * nextR[1] + prevR[3] * nextR[4] + prevR[6] * nextR[7];
  const d02 = prevR[0] * nextR[2] + prevR[3] * nextR[5] + prevR[6] * nextR[8];
  const d10 = prevR[1] * nextR[0] + prevR[4] * nextR[3] + prevR[7] * nextR[6];
  const d11 = prevR[1] * nextR[1] + prevR[4] * nextR[4] + prevR[7] * nextR[7];
  const d12 = prevR[1] * nextR[2] + prevR[4] * nextR[5] + prevR[7] * nextR[8];
  const d20 = prevR[2] * nextR[0] + prevR[5] * nextR[3] + prevR[8] * nextR[6];
  const d21 = prevR[2] * nextR[1] + prevR[5] * nextR[4] + prevR[8] * nextR[7];
  const d22 = prevR[2] * nextR[2] + prevR[5] * nextR[5] + prevR[8] * nextR[8];

  const trace = d00 + d11 + d22;
  const cosTheta = Math.max(-1, Math.min(1, (trace - 1) * 0.5));
  const theta = Math.acos(cosTheta);
  const sinTheta = Math.sin(theta);
  const scale = (theta < 1e-4 || Math.abs(sinTheta) < 1e-6 ? 0.5 : theta / (2 * sinTheta)) / dtSec;

  const clamp = (w: number) => Math.max(-MAX_GYRO_RAD_S, Math.min(MAX_GYRO_RAD_S, w));
  return [clamp((d21 - d12) * scale), clamp((d02 - d20) * scale), clamp((d10 - d01) * scale)];
}

/**
 * Convert world rotation matrix R into CSS 3D stage transform `matrix3d(...)`.
 * Maps Portrait (0, 90, 0) -> Identity (upright facing viewer),
 * Display up (0, 0, 0) -> flat facing sky, Landscape left (90, 0, -90) -> 90° CCW facing viewer.
 */
export function matrixToCssTransform(r: Mat3): string {
  // M = P * R * S (column-major for CSS matrix3d)
  const fmt = (v: number) => (Math.abs(v) < 1e-7 ? "0" : v.toFixed(6));
  const vals = [
    r[0], -r[6], -r[3], 0,
    -r[1], r[7], r[4], 0,
    r[2], -r[8], -r[5], 0,
    0, 0, 0, 1,
  ];
  return `matrix3d(${vals.map(fmt).join(",")})`;
}

/**
 * Apply an interactive viewer-space drag rotation (around CSS X/Y/Z axes) to device matrix R.
 * Completely gimbal-lock-free even at Portrait (β = ±90°).
 */
export function applyStageDrag(r: Mat3, rotXRad: number, rotYRad: number, rotZRad: number): Mat3 {
  // Convert R -> CSS stage matrix M = P * R * S
  const m: Mat3 = [r[0], -r[1], r[2], -r[6], r[7], -r[8], -r[3], r[4], -r[5]];

  const cx = Math.cos(rotXRad), sx = Math.sin(rotXRad);
  const cy = Math.cos(rotYRad), sy = Math.sin(rotYRad);
  const cz = Math.cos(rotZRad), sz = Math.sin(rotZRad);

  const rx: Mat3 = [1, 0, 0, 0, cx, -sx, 0, sx, cx];
  const ry: Mat3 = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
  const rz: Mat3 = [cz, -sz, 0, sz, cz, 0, 0, 0, 1];

  const mNext = mulMat3(rz, mulMat3(rx, mulMat3(ry, m)));

  // Convert back R_next = P * M_next * S (since P^-1 = P, S^-1 = S)
  const rNext: Mat3 = [
    mNext[0], -mNext[1], mNext[2],
    -mNext[6], mNext[7], -mNext[8],
    -mNext[3], mNext[4], -mNext[5],
  ];
  return orthonormalizeMat3(rNext);
}

/**
 * Parse a sensor trajectory from either:
 * - JSON array (or `{ samples: [...] }`) of `{ t_ms|t|timeMs, ax, ay, az, gx?, gy?, gz? }`
 * - CSV lines: `t_ms,ax,ay,az[,gx,gy,gz]` (optional header row, `#` comments ignored)
 */
export function parseImuTrajectory(rawText: string): ImuSample[] {
  const trimmed = rawText.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { samples?: unknown }).samples)
        ? ((parsed as { samples: unknown[] }).samples)
        : [];
    const out: ImuSample[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] as Record<string, unknown>;
      if (!r || typeof r !== "object") continue;
      const t = Number(r.t_ms ?? r.timeMs ?? r.t ?? i * 20);
      const ax = Number(r.ax ?? 0);
      const ay = Number(r.ay ?? 0);
      const az = Number(r.az ?? GRAVITY);
      if (!Number.isFinite(t) || !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)) continue;
      const sample: ImuSample = { timeMs: Math.max(0, t), accel: [ax, ay, az] };
      if (r.gx !== undefined && r.gy !== undefined && r.gz !== undefined) {
        const gx = Number(r.gx);
        const gy = Number(r.gy);
        const gz = Number(r.gz);
        if (Number.isFinite(gx) && Number.isFinite(gy) && Number.isFinite(gz)) {
          sample.gyro = [gx, gy, gz];
        }
      }
      out.push(sample);
    }
    return out.sort((a, b) => a.timeMs - b.timeMs);
  }

  const out: ImuSample[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#")) continue;
    const cols = clean.split(/[,\s;]+/).filter(Boolean);
    if (cols.length < 4) continue;
    const nums = cols.map(Number);
    if (nums.slice(0, 4).some((n) => !Number.isFinite(n))) continue; // skip header row
    const sample: ImuSample = {
      timeMs: Math.max(0, nums[0]),
      accel: [nums[1], nums[2], nums[3]],
    };
    if (nums.length >= 7 && nums.slice(4, 7).every(Number.isFinite)) {
      sample.gyro = [nums[4], nums[5], nums[6]];
    }
    out.push(sample);
  }
  return out.sort((a, b) => a.timeMs - b.timeMs);
}
