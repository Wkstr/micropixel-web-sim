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

    // Wait briefly for real PNG/JPEG cover thumbnails to settle
    await page.waitForTimeout(500);
    const hallHashEn = await sampleMainCanvasHash(page);
    const nonBlackEn = Number(hallHashEn.split(":")[1]);
    expect(nonBlackEn).toBeGreaterThan(20_000);

    // 2. Built-in catalog excludes font-benchmark and polygon-benchmark (9 WASM apps + 3 Pocket Lua apps)
    const appValues = await page.locator("#app-select option").evaluateAll((opts) =>
      opts.map((o) => (o as HTMLOptionElement).value).filter(Boolean),
    );
    expect(appValues).toHaveLength(12);
    expect(appValues.filter((v) => !v.startsWith("pocket-lua:"))).toHaveLength(9);
    expect(appValues.filter((v) => v.startsWith("pocket-lua:"))).toHaveLength(3);
    expect(appValues).not.toContain("font-benchmark");
    expect(appValues).not.toContain("polygon-benchmark");

    // 3. Top-bar language selector changes ONLY the outer simulator UI, NOT the internal device LVGL UI
    const hallHeaderBefore = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    await page.locator("#locale-select").selectOption("zh-CN");
    await expect(page.locator("#btn-home")).toHaveText("主页");
    await page.waitForTimeout(250);
    const hallHeaderAfterOuterZh = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    expect(hallHeaderAfterOuterZh).toBe(hallHeaderBefore);
    await page.locator("#locale-select").selectOption("en");
    await expect(page.locator("#btn-home")).toHaveText("Home");

    // 4. Tap first Hall card (blocks: x=40..266, y=208..452 -> center 150, 310) to launch app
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
    const pressPowerKey = async (holdMs: number) => {
      const box = await powerBtn.boundingBox();
      if (!box) throw new Error("Power hotspot boundingBox missing");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(holdMs);
      await page.mouse.up();
    };

    await pressPowerKey(80);

    await expect(page.locator("#status-badge")).toHaveText("sleep");
    await expect(page.locator("#pwr-state-pill")).toHaveText("Sleeping");
    await expect(page.locator(".dim-layer")).toHaveClass(/sleeping/);

    // Tapping card 0 while sleeping must NOT launch an app
    await tapLogical(page, 150, 310);
    await page.waitForTimeout(200);
    await expect(page.locator("#status-badge")).toHaveText("sleep");

    // Short-press green Power Key again -> Wake cleanly to Hall
    await pressPowerKey(80);
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await expect(page.locator("#pwr-state-pill")).toHaveText("Awake");

    // 3. Launch app, then hold green Power Key >= 1s -> Soft Reboot back to Hall
    await tapLogical(page, 150, 310);
    await expect(page.locator("#status-badge")).toHaveText("running", { timeout: 15_000 });
    await page.waitForTimeout(250);

    await pressPowerKey(1120);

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

  test("Real-device Language Pack flow: Settings > Language downloads official MPXBNDL Noto pack independently of outer UI", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const fetchedBundles: string[] = [];
    page.on("response", (resp) => {
      if (resp.url().includes("micropixel.fonts.noto.") && resp.status() === 200) {
        fetchedBundles.push(resp.url());
      }
    });

    await page.goto("/");
    await expect(page.locator("#status-badge")).toHaveText("hall", { timeout: 15_000 });
    await page.waitForTimeout(350);

    // 1. Default English boots WITHOUT preloading any CJK language pack
    expect(fetchedBundles).toEqual([]);
    const hallHeaderEn = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });

    // 2. Open Settings (668, 106) -> Language (400, 440) -> Chinese (Simplified) (400, 320)
    await tapLogical(page, 668, 106);
    await page.waitForTimeout(300);
    await tapLogical(page, 400, 440);
    await page.waitForTimeout(300);
    await tapLogical(page, 400, 320);
    // Wait for preflight + LVGL confirmation sheet slide-in animation
    await page.waitForTimeout(600);

    // 3. Tap Confirm (400, 1110) -> downloads real micropixel.fonts.noto.zh-cn.bundle.bin and switches internal UI
    await tapLogical(page, 400, 1110);
    await expect.poll(() => fetchedBundles.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
    expect(fetchedBundles[0]).toContain("micropixel.fonts.noto.zh-cn.bundle.bin");

    // Wait for MPXBNDL verify + IndexedDB persist + LVGL re-render, then return to Hall via Home
    await page.waitForTimeout(800);
    // Outer Web UI language remains English (completely decoupled from internal device locale!)
    await expect(page.locator("#locale-select")).toHaveValue("en");
    await expect(page.locator("#btn-home")).toHaveText("Home");

    await page.locator("#btn-home").click();
    await page.waitForTimeout(350);
    const hallHeaderZh = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    expect(hallHeaderZh).not.toBe(hallHeaderEn);

    // 4. Reload browser -> restores zh-CN + Noto pack directly from IndexedDB WITHOUT re-downloading!
    fetchedBundles.length = 0;
    await page.reload();
    await expect(page.locator("#status-badge")).toHaveText("hall", { timeout: 15_000 });
    await page.waitForTimeout(450);
    expect(fetchedBundles).toEqual([]);
    const hallHeaderAfterReload = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    expect(hallHeaderAfterReload).toBe(hallHeaderZh);
    await expect(page.locator("#locale-select")).toHaveValue("en");

    // 5. Reset Settings clears installed language pack and restores English Hall
    await page.locator("#btn-reset-settings").click();
    await page.waitForTimeout(400);
    const hallHeaderAfterReset = await sampleMainCanvasHash(page, { x: 0, y: 50, w: 800, h: 160 });
    expect(hallHeaderAfterReset).toBe(hallHeaderEn);

    expect(pageErrors).toEqual([]);
  });

  test("Deploy to Device modal: connects to cloud packager API and exports verified MPXBNDL .bundle.bin", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // Build a minimal valid MPXBNDL app bundle in Node to serve from a mocked cloud packager URL
    const fnv1a = (bytes: Uint8Array): number => {
      let h = 0x811c9dc5;
      for (let i = 0; i < bytes.length; i++) {
        h ^= bytes[i];
        h = Math.imul(h, 0x01000193) >>> 0;
      }
      return h >>> 0;
    };
    const bundle = new Uint8Array(65536);
    const dv = new DataView(bundle.buffer);
    const appIdBytes = new TextEncoder().encode("micropixel.blocks");
    const aot = new Uint8Array([0x00, 0x61, 0x6f, 0x74, 0x01, 0x02, 0x03, 0x04]);
    const meta = new TextEncoder().encode(
      JSON.stringify({
        schema_version: 1,
        package_type: "app",
        display_name: { default: "en", values: { en: "Juicy Blocks" } },
        core_abi: 131072,
        version: "0.1.2",
      }),
    );
    bundle.set([0x4d, 0x50, 0x58, 0x42, 0x4e, 0x44, 0x4c, 0x00], 0);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, 128, true);
    dv.setUint32(16, bundle.byteLength, true);
    dv.setUint32(20, 128, true);
    bundle.set(appIdBytes, 24);
    dv.setUint32(88, appIdBytes.byteLength, true);
    dv.setUint32(92, 2, true);
    dv.setUint32(96, 1, true);
    dv.setUint32(104, fnv1a(bundle.subarray(0, 128)), true);
    bundle.set(aot, 256);
    dv.setUint32(128, 1, true);
    dv.setUint32(128 + 8, 256, true);
    dv.setUint32(128 + 12, aot.byteLength, true);
    dv.setUint32(128 + 16, fnv1a(aot), true);
    dv.setUint32(128 + 20, 1, true);
    dv.setUint32(128 + 36, 1, true);
    dv.setUint32(128 + 40, 1, true);
    bundle.set(meta, 320);
    dv.setUint32(176, 3, true);
    dv.setUint32(176 + 8, 320, true);
    dv.setUint32(176 + 12, meta.byteLength, true);
    dv.setUint32(176 + 16, fnv1a(meta), true);
    dv.setUint32(176 + 20, 7, true);

    await page.route("https://packager.test/api/v1/health", async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ok: true, targets: ["riscv32-ilp32f", "xtensa"] }),
      });
    });
    await page.route("https://packager.test/api/v1/package*", async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Cross-Origin-Resource-Policy": "cross-origin",
          "Content-Type": "application/vnd.micropixel.app",
          "X-MicroPixel-App-Id": "micropixel.blocks",
          "X-MicroPixel-Target": "riscv32-ilp32f",
        },
        body: Buffer.from(bundle),
      });
    });

    await page.goto("/?packagerUrl=https://packager.test");
    await expect(page.locator("#status-badge")).toHaveText("hall", { timeout: 15_000 });

    await page.locator("#btn-deploy").click();
    await expect(page.locator("#deploy-modal")).toBeVisible();
    await expect(page.locator("#deploy-modal-body")).toContainText("riscv32-ilp32f, xtensa");

    await page.locator("#btn-deploy-export").click();
    await expect(page.locator("#deploy-modal-body .deploy-status.ok")).toContainText(
      "micropixel.blocks-0.1.2-riscv32-ilp32f.bundle.bin",
    );

    await page.keyboard.press("Escape");
    await expect(page.locator("#deploy-modal")).toBeHidden();
    expect(pageErrors).toEqual([]);
  });
});
