// SPDX-License-Identifier: Apache-2.0
// Browser-level E2E regression suite for Seeed reTerminal D1001 (800x1280 portrait).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SNAKE_MPXSIM_PATH = path.resolve(THIS_DIR, "../artifacts/apps/snake.mpxsim");

const D1001_W = 800;
const D1001_H = 1280;

async function toClientCoords(page: Page, logicalX: number, logicalY: number): Promise<{ x: number; y: number }> {
  const box = await page.locator(".screen-viewport").boundingBox();
  if (!box) throw new Error("D1001 .screen-viewport not found");
  return {
    x: box.x + (logicalX / D1001_W) * box.width,
    y: box.y + (logicalY / D1001_H) * box.height,
  };
}

async function tapLogical(page: Page, lx: number, ly: number): Promise<void> {
  const pt = await toClientCoords(page, lx, ly);
  await page.mouse.move(pt.x, pt.y);
  await page.mouse.down();
  await page.waitForTimeout(60);
  await page.mouse.up();
}

async function swipeLogical(
  page: Page,
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  steps = 10,
): Promise<void> {
  const p0 = await toClientCoords(page, fromX, fromY);
  const p1 = await toClientCoords(page, toX, toY);
  await page.mouse.move(p0.x, p0.y);
  await page.mouse.down();
  await page.waitForTimeout(40);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await page.mouse.move(p0.x + (p1.x - p0.x) * t, p0.y + (p1.y - p0.y) * t);
    await page.waitForTimeout(20);
  }
  await page.mouse.up();
}

async function sampleMainCanvasHash(page: Page, rect?: { x: number; y: number; w: number; h: number }): Promise<string> {
  return await page.evaluate((r) => {
    const canvas = document.querySelector(".screen-viewport canvas:not(.overlay-canvas)") as HTMLCanvasElement | null;
    if (!canvas) throw new Error("Main canvas missing");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2d context missing");
    const x = r?.x ?? 0;
    const y = r?.y ?? 0;
    const w = r?.w ?? canvas.width;
    const h = r?.h ?? canvas.height;
    const data = ctx.getImageData(x, y, w, h).data;
    // Fast FNV-1a 32-bit over sampled pixels + non-black count
    let hash = 0x811c9dc5;
    let nonBlack = 0;
    for (let i = 0; i < data.length; i += 16) {
      if (data[i] > 12 || data[i + 1] > 12 || data[i + 2] > 12) nonBlack++;
      hash ^= data[i];
      hash = Math.imul(hash, 0x01000193) >>> 0;
      hash ^= data[i + 1];
      hash = Math.imul(hash, 0x01000193) >>> 0;
      hash ^= data[i + 2];
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return `${hash.toString(16)}:${nonBlack}`;
  }, rect);
}

async function countOverlayNonEmptyPixels(page: Page, yMax = 80): Promise<number> {
  return await page.evaluate((limitY) => {
    const overlay = document.querySelector(".screen-viewport canvas.overlay-canvas") as HTMLCanvasElement | null;
    if (!overlay) return 0;
    const ctx = overlay.getContext("2d");
    if (!ctx) return 0;
    const data = ctx.getImageData(0, 0, overlay.width, Math.min(limitY, overlay.height)).data;
    let count = 0;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] > 20) count++;
    }
    return count;
  }, yMax);
}

test.describe("Seeed reTerminal D1001 Web Simulator E2E", () => {
  test("Hall boot, CJK font switch, card launch, Control Center brightness & Perf HUD, Suspend-to-Hall & Resume/Stop", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/");

    // 1. D1001 boots into LVGL 9.6 App Hall in SAB + Atomics mode
    await expect(page.locator("#board-select")).toHaveValue("reterminal-d1001");
    await expect(page.locator("#mode-badge")).toContainText("SAB + Atomics");
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await expect(page.locator("#btn-control")).toBeVisible();

    // Wait briefly for real PNG/JPEG cover thumbnails & default CJK font to settle
    await page.waitForTimeout(500);
    const hallHashEn = await sampleMainCanvasHash(page);
    const nonBlackEn = Number(hallHashEn.split(":")[1]);
    expect(nonBlackEn).toBeGreaterThan(20_000);

    // 2. Built-in CJK subset font renders zh-CN without any manual font upload
    await page.locator("#locale-select").selectOption("zh-CN");
    await page.waitForTimeout(350);
    const hallHashZh = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    await page.locator("#locale-select").selectOption("en");
    await page.waitForTimeout(350);
    const hallHeaderEn = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    expect(hallHashZh).not.toBe(hallHeaderEn);

    // 3. Tap first Hall card (blocks: x=40..266, y=208..452 -> center 150, 310) to launch app
    await tapLogical(page, 150, 310);
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });
    await page.waitForTimeout(600);
    const runningHash = await sampleMainCanvasHash(page);
    expect(runningHash).not.toBe(hallHashEn);

    // 4. Swipe down from top edge to open D1001 LVGL Control Center
    await swipeLogical(page, 400, 12, 400, 260);
    await expect(page.locator("#btn-control")).toHaveClass(/active/);
    await page.waitForTimeout(300);

    // Drag Brightness slider inside Control Center (track x=93..347, y=332) to ~30%
    const initialBright = Number(await page.locator("#rng-bright").inputValue());
    await swipeLogical(page, 280, 332, 130, 332, 6);
    await page.waitForTimeout(250);
    const updatedBright = Number(await page.locator("#rng-bright").inputValue());
    expect(updatedBright).not.toBe(initialBright);
    expect(updatedBright).toBeLessThan(65);
    await expect(page.locator("#val-bright")).toHaveText(`${updatedBright}%`);

    // Tap Performance HUD quick tile in Control Center (quick[2]: center 640, 113)
    await tapLogical(page, 640, 113);
    await page.waitForTimeout(200);

    // Tap scrim below Control Center dialog (y=900) to dismiss and return to foreground Guest
    await tapLogical(page, 400, 900);
    await expect(page.locator("#btn-control")).not.toHaveClass(/active/);
    await page.waitForTimeout(450);

    // Verify top-center Performance HUD pill rendered on overlayCanvas
    const hudPixels = await countOverlayNonEmptyPixels(page, 80);
    expect(hudPixels).toBeGreaterThan(200);

    // Wait past LVGL post-gesture release guard (>300ms)
    await page.waitForTimeout(400);

    // 5. Swipe up from bottom center to trigger Suspend-to-Hall
    await swipeLogical(page, 400, 1265, 400, 980);
    await expect(page.locator("#status-badge")).toHaveText(/^(paused|suspended)$/);
    await expect(page.locator("#btn-suspend")).toHaveText("Resume");
    await page.waitForTimeout(400);

    // Tap card 0 again to instantly resume suspended app
    await tapLogical(page, 150, 310);
    await expect(page.locator("#status-badge")).toHaveText("running");
    await page.waitForTimeout(450);

    // Swipe up again and tap red Stop button on card 0 (x=237, y=235)
    await swipeLogical(page, 400, 1265, 400, 980);
    await expect(page.locator("#status-badge")).toHaveText(/^(paused|suspended)$/);
    await page.waitForTimeout(450);
    await tapLogical(page, 237, 235);
    await expect(page.locator("#status-badge")).toHaveText("hall");

    expect(pageErrors).toEqual([]);
  });

  test("3D IMU XY joystick tilts device model and 0g Hold triggers weightlessness", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/?app=gravity-balls");
    await expect(page.locator("#board-select")).toHaveValue("reterminal-d1001");
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });

    // Initial flat resting state: 1.00g (+9.81 m/s^2 on +Z)
    await expect(page.locator("#imu-g-badge")).toHaveText("1.00g");
    await expect(page.locator("#imu-readout")).toContainText("+9.81 m/s²");
    const initialTransform = await page.locator("#imu-device-3d").evaluate((el) => (el as HTMLElement).style.transform);

    // Disable spring so tilt holds after dragging the circular XY joystick
    await page.locator("#imu-spring").uncheck();
    const padBox = await page.locator("#imu-push-pad").boundingBox();
    if (!padBox) throw new Error("#imu-push-pad missing");
    const cx = padBox.x + padBox.width / 2;
    const cy = padBox.y + padBox.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 28, cy + 18, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(150);

    // Verify 3D model rotated and readout reflects non-zero tilt acceleration
    const tiltedTransform = await page.locator("#imu-device-3d").evaluate((el) => (el as HTMLElement).style.transform);
    expect(tiltedTransform).not.toBe(initialTransform);
    const axVal = Number(await page.locator("#imu-ax-num").inputValue());
    const ayVal = Number(await page.locator("#imu-ay-num").inputValue());
    expect(Math.hypot(axVal, ayVal)).toBeGreaterThan(2.0);

    // Hold 0g Hold button -> weightlessness (0.00g, A: 0, 0, 0)
    const zeroGBtn = page.locator("#imu-zero-g");
    const zBox = await zeroGBtn.boundingBox();
    if (!zBox) throw new Error("#imu-zero-g missing");
    await page.mouse.move(zBox.x + zBox.width / 2, zBox.y + zBox.height / 2);
    await page.mouse.down();
    await expect(page.locator("#imu-g-badge")).toHaveText("0.00g");
    await expect(page.locator("#imu-readout")).toContainText("+0.00, +0.00, +0.00 m/s²");

    // Release 0g Hold -> restores gravity (~1.00g)
    await page.mouse.up();
    await expect(page.locator("#imu-g-badge")).toHaveText("1.00g");

    expect(pageErrors).toEqual([]);
  });

  test("Wi-Fi / Auto-Sleep sync, green Power Key short-press sleep/wake, and 1s long-press reboot", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/");
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await expect(page.locator("#pwr-state-pill")).toHaveText("Awake");

    // 1. Toggle Wi-Fi and Auto-Sleep controls in Peripherals panel (synced to LVGL SysUI)
    const wifiChk = page.locator("#pwr-wifi");
    await expect(wifiChk).toBeChecked();
    await wifiChk.uncheck();
    await expect(wifiChk).not.toBeChecked();
    await wifiChk.check();
    await expect(wifiChk).toBeChecked();

    await page.locator("#pwr-autosleep-min").selectOption("10");
    await page.locator("#pwr-autosleep").uncheck();
    await expect(page.locator("#pwr-autosleep-min")).toBeDisabled();
    await page.locator("#pwr-autosleep").check();
    await expect(page.locator("#pwr-autosleep-min")).toBeEnabled();

    // 2. Short-press green Power Key hotspot on D1001 bezel -> Sleep (blocks touches) -> Wake
    const powerBtn = page.locator('[data-hotspot="power_key"]');
    await expect(powerBtn).toBeVisible();
    const pBox = await powerBtn.boundingBox();
    if (!pBox) throw new Error("Power hotspot boundingBox missing");

    await page.mouse.move(pBox.x + pBox.width / 2, pBox.y + pBox.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(80);
    await page.mouse.up();

    await expect(page.locator("#status-badge")).toHaveText("sleep");
    await expect(page.locator("#pwr-state-pill")).toHaveText("Sleeping");
    await expect(page.locator(".dim-layer")).toHaveClass(/sleeping/);

    // Tapping card 0 while sleeping must NOT launch an app
    await tapLogical(page, 150, 310);
    await page.waitForTimeout(200);
    await expect(page.locator("#status-badge")).toHaveText("sleep");

    // Short-press green Power Key again -> Wake cleanly to Hall
    await page.mouse.move(pBox.x + pBox.width / 2, pBox.y + pBox.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(80);
    await page.mouse.up();
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await expect(page.locator("#pwr-state-pill")).toHaveText("Awake");

    // 3. Launch app, then hold green Power Key >= 1s -> Soft Reboot back to Hall
    await tapLogical(page, 150, 310);
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });
    await page.waitForTimeout(250);

    await page.mouse.move(pBox.x + pBox.width / 2, pBox.y + pBox.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1120);
    await page.mouse.up();

    await expect(page.locator("#status-badge")).toHaveText("hall", { timeout: 10_000 });
    await expect(page.locator("#pwr-state-pill")).toHaveText("Awake");

    expect(pageErrors).toEqual([]);
  });

  test("Persists user-installed .mpxsim apps, LVGL uninstall, and system settings across reloads", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/");
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await expect(page.locator("#storage-apps-badge")).toContainText("0 user");

    // 1. Modify system settings (locale, brightness, volume, Wi-Fi, Auto-Sleep)
    await page.locator("#locale-select").selectOption("zh-CN");
    await page.locator("#rng-bright").fill("42");
    await page.locator("#rng-bright").dispatchEvent("input");
    await page.locator("#rng-vol").fill("55");
    await page.locator("#rng-vol").dispatchEvent("input");
    await page.locator("#pwr-wifi").uncheck();
    await page.locator("#pwr-autosleep-min").selectOption("15");
    // Wait past 120ms settings debounce so IndexedDB write commits
    await page.waitForTimeout(250);

    // 2. Install a real .mpxsim package via Open App input -> persists to Extension Storage & launches
    await page.locator("#file-app").setInputFiles(SNAKE_MPXSIM_PATH);
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });
    await expect(page.locator("#storage-apps-badge")).toContainText("1 个用户应用");
    await expect(page.locator("#installed-apps-list")).toContainText("Juicy Snake");

    // Return to Hall cleanly before reloading
    await page.locator("#app-select").selectOption("");
    await expect(page.locator("#status-badge")).toHaveText("hall");

    // 3. Reload browser and verify BOTH settings (including Chinese outer UI) and installed user app survived via IndexedDB
    await page.reload();
    await expect(page.locator("#status-badge")).toHaveText("hall", { timeout: 15_000 });
    await expect(page.locator("#locale-select")).toHaveValue("zh-CN");
    await expect(page.locator("#btn-home")).toHaveText("主页");
    await expect(page.locator("#rng-bright")).toHaveValue("42");
    await expect(page.locator("#val-bright")).toHaveText("42%");
    await expect(page.locator("#rng-vol")).toHaveValue("55");
    await expect(page.locator("#val-vol")).toHaveText("55%");
    await expect(page.locator("#pwr-wifi")).not.toBeChecked();
    await expect(page.locator("#pwr-autosleep-min")).toHaveValue("15");
    await expect(page.locator("#storage-apps-badge")).toContainText("1 个用户应用");
    await expect(page.locator("#installed-apps-list")).toContainText("Juicy Snake");

    // 4. Launch persisted user app from IndexedDB after reload, suspend it via Home,
    //    then uninstall it directly via LVGL Settings -> App Management (even while suspended!)
    await page.locator("[data-launch-user-app]").first().click();
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });
    await page.locator("#btn-home").click();
    await expect(page.locator("#status-badge")).toHaveText(/^(paused|suspended)$/);
    await page.waitForTimeout(350);

    // Open Settings -> App Management -> tap Extension Storage user app row (y=220) -> Uninstall -> Confirm
    await tapLogical(page, 668, 106);
    await page.waitForTimeout(250);
    await tapLogical(page, 400, 812);
    await page.waitForTimeout(250);
    await tapLogical(page, 400, 220);
    await page.waitForTimeout(300);
    await tapLogical(page, 400, 1110);
    await page.waitForTimeout(300);
    await tapLogical(page, 400, 1110);
    await expect(page.locator("#storage-apps-badge")).toContainText("0 个用户应用 · 0 KiB");
    await expect(page.locator("#status-badge")).toHaveText("hall");

    // Return to Hall via Home button and test Hall card long-press uninstall on built-in card 0
    await page.locator("#btn-home").click();
    await page.waitForTimeout(350);
    const card0 = await toClientCoords(page, 150, 310);
    await page.mouse.move(card0.x, card0.y);
    await page.mouse.down();
    await page.waitForTimeout(680);
    await page.mouse.up();
    await page.waitForTimeout(300);
    await tapLogical(page, 400, 1110); // Uninstall in Actions sheet
    await page.waitForTimeout(300);
    await tapLogical(page, 400, 1110); // Confirm Uninstall
    await expect(page.locator("#btn-restore-builtins")).toContainText("恢复内置应用 (1)");
    await page.waitForTimeout(200);

    await page.reload();
    await expect(page.locator("#status-badge")).toHaveText("hall", { timeout: 15_000 });
    await expect(page.locator("#storage-apps-badge")).toContainText("0 个用户应用 · 0 KiB");
    await expect(page.locator("#btn-restore-builtins")).toContainText("恢复内置应用 (1)");

    // 7. Reset Settings restores all defaults, English outer UI, and built-in apps
    await page.locator("#btn-reset-settings").click();
    await expect(page.locator("#locale-select")).toHaveValue("en");
    await expect(page.locator("#btn-home")).toHaveText("Home");
    await expect(page.locator("#rng-bright")).toHaveValue("85");
    await expect(page.locator("#rng-vol")).toHaveValue("80");
    await expect(page.locator("#pwr-wifi")).toBeChecked();
    await expect(page.locator("#pwr-autosleep-min")).toHaveValue("5");
    await expect(page.locator("#btn-restore-builtins")).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  });

  test("Bilingual outer UI, Help (?) modal, Toast feedback, enhanced DevTools, and USB Device tab", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto("/?app=blocks");
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });

    // 1. Bilingual outer UI follows locale switch
    await expect(page.locator("#btn-home")).toHaveText("Home");
    await page.locator("#locale-select").selectOption("zh-CN");
    await expect(page.locator("#btn-home")).toHaveText("主页");
    await expect(page.locator("#btn-peripherals")).toHaveText("外设面板");

    // 2. Help (?) modal opens via button and closes via Escape
    await page.locator("#btn-help").click();
    await expect(page.locator("#help-modal")).toBeVisible();
    await expect(page.locator("#help-modal-title")).toContainText("快捷键与设备手势指南");
    await page.keyboard.press("Escape");
    await expect(page.locator("#help-modal")).toBeHidden();

    // 3. Screenshot triggers live Toast notification
    await page.locator("#btn-screenshot").click();
    await expect(page.locator("#toast-container .toast")).toBeVisible();
    await expect(page.locator("#toast-container .toast")).toContainText("截图已保存");

    // 4. Enhanced DevTools: Console search, Graphics sparklines + CPU note, Quotas bars, USB Device tab
    await page.locator("#btn-devtools-toggle").click();
    await expect(page.locator("#log-search")).toBeVisible();
    await page.locator("#log-search").fill("Screenshot");
    await expect(page.locator("#devtools-body .log-line").first()).toContainText("Screenshot");

    await page.locator('#devtools .tab[data-tab="graphics"]').click();
    await expect(page.locator(".sparkline-svg")).toHaveCount(2);
    await expect(page.locator(".perf-note")).toContainText("ESP32-P4");

    await page.locator('#devtools .tab[data-tab="quotas"]').click();
    await expect(page.locator(".quota-track")).toHaveCount(5);

    await page.locator('#devtools .tab[data-tab="serial"]').click();
    await expect(page.locator("#devtools-body")).toContainText("USB");

    expect(pageErrors).toEqual([]);
  });
});
