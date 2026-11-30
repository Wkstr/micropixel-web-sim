// SPDX-License-Identifier: Apache-2.0
// IMU attitude synthesis & CSV/JSON sensor trajectory parser for reTerminal D1001 (LSM6DS3TR-C 6-axis).

export interface ImuSample {
  timeMs: number;
  accel: [number, number, number];
  gyro?: [number, number, number];
}

const GRAVITY = 9.80665;

/** Compute right-handed device-frame gravity vector (+X right, +Y up, +Z out of screen) from pitch/roll in degrees. */
export function attitudeToAccel(pitchDeg: number, rollDeg: number): [number, number, number] {
  const pitch = (pitchDeg * Math.PI) / 180;
  const roll = (rollDeg * Math.PI) / 180;
  const ax = GRAVITY * Math.sin(roll);
  const ay = GRAVITY * Math.sin(pitch) * Math.cos(roll);
  const az = GRAVITY * Math.cos(pitch) * Math.cos(roll);
  return [ax, ay, az];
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
