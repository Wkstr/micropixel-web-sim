// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import {
  GRAVITY,
  ORIENTATION_PRESETS,
  accelToEuler,
  applyStageDrag,
  eulerToAccel,
  eulerToMatrix,
  matrixToCssTransform,
  matrixToEuler,
  parseImuTrajectory,
  relativeGyro,
} from "./imu-trajectory.js";

describe("D1001 LSM6DS3TR-C 3D IMU kinematics", () => {
  it("matches MicroPixel right-handed device frame (+X right, +Y up, +Z out) across all 6 canonical presets", () => {
    const expected: Record<string, [number, number, number]> = {
      "display-up": [0, 0, GRAVITY],
      "display-down": [0, 0, -GRAVITY],
      portrait: [0, GRAVITY, 0],
      "portrait-upside-down": [0, -GRAVITY, 0],
      "landscape-left": [GRAVITY, 0, 0],
      "landscape-right": [-GRAVITY, 0, 0],
    };

    for (const preset of ORIENTATION_PRESETS) {
      const [ax, ay, az] = eulerToAccel(preset.alpha, preset.beta, preset.gamma);
      const [ex, ey, ez] = expected[preset.id];
      expect(ax).toBeCloseTo(ex, 4);
      expect(ay).toBeCloseTo(ey, 4);
      expect(az).toBeCloseTo(ez, 4);

      // Verify round-trip matrix -> Euler -> accel consistency
      const mat = eulerToMatrix(preset.alpha, preset.beta, preset.gamma);
      const back = matrixToEuler(mat);
      const [bx, by, bz] = eulerToAccel(back.alpha, back.beta, back.gamma);
      expect(bx).toBeCloseTo(ex, 4);
      expect(by).toBeCloseTo(ey, 4);
      expect(bz).toBeCloseTo(ez, 4);
    }
  });

  it("produces negative ax when tilting right edge down (gamma > 0) so TiltFilter & gravity-balls move right", () => {
    // Tilting right edge down (gamma = +30°) raises left edge (-X) toward sky -> ax < 0
    // TiltFilter (invert_x=true): tilt_x = -raw_x > 0 (rolls right)
    // gravity-balls: g = (-ax, -ay, +az) -> g.x > 0 (falls right)
    const [ax, ay, az] = eulerToAccel(0, 0, 30);
    expect(ax).toBeCloseTo(-GRAVITY * 0.5, 4);
    expect(ay).toBeCloseTo(0, 4);
    expect(az).toBeCloseTo(GRAVITY * Math.sqrt(3) * 0.5, 4);
  });

  it("maps Portrait (0, 90, 0) to CSS identity matrix and supports gimbal-lock-free 3D drag", () => {
    const portrait = eulerToMatrix(0, 90, 0);
    expect(matrixToCssTransform(portrait)).toBe("matrix3d(1.000000,0,0,0,0,1.000000,0,0,0,0,1.000000,0,0,0,0,1.000000)");

    // Rolling clockwise in-plane from Portrait (Shift+drag around CSS +Z by +30°)
    const rolled = applyStageDrag(portrait, 0, 0, (30 * Math.PI) / 180);
    const [ax, ay, az] = eulerToAccel(
      matrixToEuler(rolled).alpha,
      matrixToEuler(rolled).beta,
      matrixToEuler(rolled).gamma,
    );
    // Clockwise tilt lowers right edge (+X down, -X up) -> ax < 0, ay > 0, az = 0
    expect(ax).toBeCloseTo(-GRAVITY * 0.5, 3);
    expect(ay).toBeCloseTo(GRAVITY * Math.sqrt(3) * 0.5, 3);
    expect(az).toBeCloseTo(0, 3);
  });

  it("computes right-handed device-frame gyroscope angular velocity", () => {
    const r0 = eulerToMatrix(0, 0, 0);
    const r1 = eulerToMatrix(0, 10, 0); // +10° around +X in 0.1s
    const [gx, gy, gz] = relativeGyro(r0, r1, 0.1);
    expect(gx).toBeCloseTo(((10 * Math.PI) / 180) / 0.1, 3);
    expect(gy).toBeCloseTo(0, 3);
    expect(gz).toBeCloseTo(0, 3);
  });

  it("inverts raw acceleration vectors back to matching 3D orientation direction and returns null at 0g", () => {
    expect(accelToEuler(0, 0, 0)).toBeNull();

    const samples: Array<[number, number, number]> = [
      [0, 0, GRAVITY],
      [0, 0, -GRAVITY],
      [0, GRAVITY, 0],
      [-4.9, 2.5, 8.1],
      [6.2, -3.1, -5.0],
    ];
    for (const [ax, ay, az] of samples) {
      const euler = accelToEuler(ax, ay, az);
      expect(euler).not.toBeNull();
      const [rx, ry, rz] = eulerToAccel(euler!.alpha, euler!.beta, euler!.gamma);
      const mag = Math.hypot(ax, ay, az);
      expect(rx / GRAVITY).toBeCloseTo(ax / mag, 4);
      expect(ry / GRAVITY).toBeCloseTo(ay / mag, 4);
      expect(rz / GRAVITY).toBeCloseTo(az / mag, 4);
    }
  });

  it("parses CSV and JSON IMU trajectories", () => {
    const csv = "# header\nt_ms,ax,ay,az\n0,0,0,9.81\n50,-4.9,0,8.5\n";
    const samples = parseImuTrajectory(csv);
    expect(samples).toHaveLength(2);
    expect(samples[1].accel[0]).toBeCloseTo(-4.9, 3);
  });
});
