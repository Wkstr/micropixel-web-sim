// SPDX-License-Identifier: Apache-2.0
// End-to-end browser verification of the Layer-1 Vibe Coding live bridge:
//  - `sim_bridge.py` heartbeat (`browserConnected: true`)
//  - Automatic local app launch + Deploy modal pre-selecting the local app (`__adhoc__`)
//  - Live board switch via `POST /api/sim/board`
//  - High-level agent interactions (`tap`, `key`, `imu`, `wait`) via `POST /api/sim/input`
//  - Live PNG screenshot capture via `POST /api/sim/screenshot`
//  - Automatic browser hot-reload via `POST /api/sim/reload`

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const BRIDGE_SCRIPT = path.join(REPO_ROOT, "server", "sim_bridge.py");
const BLOCKS_MPXSIM = path.join(REPO_ROOT, "artifacts", "apps", "blocks.mpxsim");

async function waitForHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${url}/api/sim/health`);
      if (resp.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`sim_bridge.py did not become ready at ${url}`);
}

test.describe("Layer-1 Vibe Coding Live Bridge & Hot-Reload E2E", () => {
  test("auto-loads local app, handles live board switch, input injection, screenshot API, and hot-reload", async ({
    page,
  }) => {
    const port = 4188;
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc: ChildProcess = spawn(
      "python3",
      [BRIDGE_SCRIPT, "--host", "127.0.0.1", "--port", String(port), "--board", "reterminal-d1001", "--app", BLOCKS_MPXSIM],
      { cwd: REPO_ROOT, stdio: "pipe" },
    );

    try {
      await waitForHealth(baseUrl);

      // 1. Open simulator hosted by sim_bridge.py — local app auto-loads immediately
      await page.goto(baseUrl);
      await expect(page.locator("#board-select")).toHaveValue("reterminal-d1001");
      await expect(page.locator("#status-badge")).toHaveText("running");

      // 2. Bridge heartbeat reports browserConnected: true
      await expect
        .poll(async () => {
          const r = await fetch(`${baseUrl}/api/sim/health`);
          const data = (await r.json()) as { browserConnected?: boolean };
          return data.browserConnected;
        })
        .toBe(true);

      // 3. Live screenshot API returns valid PNG bytes + dimensions directly from the browser canvas
      const shotResp = await fetch(`${baseUrl}/api/sim/screenshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(shotResp.ok).toBe(true);
      const shot = (await shotResp.json()) as { ok: boolean; width: number; height: number; sha256: string; pngBase64: string };
      expect(shot.ok).toBe(true);
      expect(shot.width).toBe(800);
      expect(shot.height).toBe(1280);
      const pngBytes = Buffer.from(shot.pngBase64, "base64");
      expect(pngBytes.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      // 4. High-level agent interactions (tap + key + imu + wait) succeed
      const inputResp = await fetch(`${baseUrl}/api/sim/input`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operations: [
            { type: "tap", x: 400, y: 640, holdMs: 60 },
            { type: "key", code: "confirm", phase: "press", holdMs: 60 },
            { type: "imu", ax: 1.2, ay: -0.4, az: 9.7 },
            { type: "wait", ms: 80 },
          ],
        }),
      });
      expect(inputResp.ok).toBe(true);
      const inputData = (await inputResp.json()) as { status: string; result?: { count?: number } };
      expect(inputData.status).toBe("succeeded");
      expect(inputData.result?.count).toBe(4);

      // 5. Live board switch via API updates browser board + dimensions (metalio-claw4 = 720x720)
      const boardResp = await fetch(`${baseUrl}/api/sim/board`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ board: "metalio-claw4" }),
      });
      expect(boardResp.ok).toBe(true);
      await expect(page.locator("#board-select")).toHaveValue("metalio-claw4");

      const shotClawResp = await fetch(`${baseUrl}/api/sim/screenshot`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const shotClaw = (await shotClawResp.json()) as { ok: boolean; width: number; height: number };
      expect(shotClaw.ok).toBe(true);
      expect(shotClaw.width).toBe(720);
      expect(shotClaw.height).toBe(720);

      // 6. Hot-reload trigger reloads local app automatically and shows toast
      const reloadResp = await fetch(`${baseUrl}/api/sim/reload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(reloadResp.ok).toBe(true);
      await expect(page.locator("#toast-container")).toContainText("Hot-reloaded");
      await expect(page.locator("#status-badge")).toHaveText("running");

      // 7. Opening Deploy modal pre-selects the hot-reloaded local app (__adhoc__) for one-click flashing
      await page.locator("#btn-deploy").click();
      await expect(page.locator("#deploy-modal")).toBeVisible();
      await expect(page.locator("#deploy-app-select")).toHaveValue("__adhoc__");
      await expect(page.locator("#deploy-target-select")).toHaveValue("riscv32-ilp32f");
    } finally {
      proc.kill("SIGTERM");
    }
  });

  test("hot-reloads cleanly after server restart with same reloadToken and dismisses Control Center", async ({
    page,
  }) => {
    const port = 4189;
    const baseUrl = `http://127.0.0.1:${port}`;
    let proc: ChildProcess = spawn(
      "python3",
      [BRIDGE_SCRIPT, "--host", "127.0.0.1", "--port", String(port), "--board", "reterminal-d1001"],
      { cwd: REPO_ROOT, stdio: "pipe" },
    );

    try {
      await waitForHealth(baseUrl);

      // Boot browser while bridge has no local app yet (lands in D1001 App Hall, reloadToken=1)
      await page.goto(baseUrl);
      await expect(page.locator("#status-badge")).toHaveText("hall");

      // Open Control Center overlay before hot-reload arrives
      await page.locator("#btn-control").click();
      await expect(page.locator("#btn-control")).toHaveClass(/active/);

      // Restart sim_bridge.py on the same port with a local app (reloadToken is STILL 1, but serverId changed!)
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      proc = spawn(
        "python3",
        [BRIDGE_SCRIPT, "--host", "127.0.0.1", "--port", String(port), "--board", "reterminal-d1001", "--app", BLOCKS_MPXSIM],
        { cwd: REPO_ROOT, stdio: "pipe" },
      );
      await waitForHealth(baseUrl);

      // Existing open tab must detect the new serverId, auto-load the app, dismiss Control Center, and run
      await expect(page.locator("#toast-container")).toContainText("Hot-reloaded", { timeout: 10_000 });
      await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 10_000 });
      await expect(page.locator("#btn-control")).not.toHaveClass(/active/);
    } finally {
      proc.kill("SIGTERM");
    }
  });
});
