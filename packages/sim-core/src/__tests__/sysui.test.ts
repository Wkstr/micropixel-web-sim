// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SYSUI_HEIGHT,
  SYSUI_WIDTH,
  SysUiActivePage,
  SysUiHostEventType,
  SysUiWasmBridge,
  TouchPhase,
  extractMpxSimCover,
  findPackageCoverAsset,
  loadMpxSimArchive,
} from "../index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SYSUI_WASM_PATH = path.resolve(THIS_DIR, "../../../../artifacts/micropixel-sysui.wasm");

describe("D1001 LVGL 9.6 SysUI WASM (portrait_800x1280)", () => {
  it("renders D1001 Hall, launches app on card tap, opens Settings/StatusLayer, and switches themes", () => {
    expect(fs.existsSync(SYSUI_WASM_PATH)).toBe(true);
    const bytes = new Uint8Array(fs.readFileSync(SYSUI_WASM_PATH));
    const sysui = SysUiWasmBridge.instantiate(bytes);

    sysui.setApps([
      { id: "snake", appId: "micropixel.snake", title: "Juicy Snake", version: "0.1.1", sizeKib: 975 },
      { id: "blocks", appId: "micropixel.blocks", title: "Juicy Blocks", version: "0.1.2", sizeKib: 686 },
      { id: "tilt", appId: "micropixel.tilt", title: "Juicy Tilt", version: "0.1.1", sizeKib: 1078 },
    ]);
    sysui.setStatus({
      batteryPercent: 88,
      charging: true,
      brightnessPercent: 85,
      volumePercent: 80,
      hour: 14,
      minute: 30,
      wifiConnected: true,
    });

    // Attach a synthetic RGBA cover thumbnail to card 0 (simulating app cover or Suspend-to-Hall snapshot)
    const coverRgba = new Uint8Array(128 * 128 * 4);
    for (let i = 0; i < 128 * 128; i++) {
      coverRgba[i * 4 + 0] = 0x22;
      coverRgba[i * 4 + 1] = 0xc5;
      coverRgba[i * 4 + 2] = 0x5e;
      coverRgba[i * 4 + 3] = 0xff;
    }
    expect(sysui.setAppCoverFromRgba(0, coverRgba, 128, 128, 1001)).toBe(true);

    let now = 16;
    const step = (ms = 32) => {
      now += ms;
      sysui.tick(now);
    };
    step();
    step();

    const dirty = sysui.takeDirtyRect();
    expect(dirty).not.toBeNull();
    const darkFrame = sysui.copyFullRgba()!;
    expect(darkFrame.byteLength).toBe(SYSUI_WIDTH * SYSUI_HEIGHT * 4);

    // Switch theme to SoftIvory (2) and verify background brightens cleanly
    sysui.setTheme(2);
    step();
    const ivoryFrame = sysui.copyFullRgba()!;
    const darkBg = darkFrame[0] + darkFrame[1] + darkFrame[2];
    const ivoryBg = ivoryFrame[0] + ivoryFrame[1] + ivoryFrame[2];
    expect(ivoryBg).toBeGreaterThan(darkBg + 300);

    // Switch back to PureBlack (0)
    sysui.setTheme(0);
    step();
    sysui.takeDirtyRect();

    // Tap Settings button in D1001 portrait_800x1280 header (x=576..760, y=74..138)
    expect(sysui.getActivePage()).toBe(SysUiActivePage.HALL);
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 1, 668, 106);
    step(40);
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 1, 668, 106);
    step(40);
    step(40);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.SYSTEM_MENU);
    expect(sysui.takeDirtyRect()).not.toBeNull();

    // Navigate back to Hall
    sysui.back();
    step(40);
    step(40);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.HALL);

    // Top-edge pull-down gesture opens Status Layer control center
    sysui.drainHostEvents();
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 10, 400, 12);
    step(40);
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_MOVE, 10, 400, 220);
    step(40);
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 10, 400, 240);
    step(40);
    expect(sysui.isStatusLayerOpen()).toBe(true);
    expect(sysui.drainHostEvents().some((e) => e.type === SysUiHostEventType.OPEN_STATUS_LAYER)).toBe(true);

    // Close Status Layer and advance past post-gesture release guard (300ms)
    sysui.closeStatusLayer();
    step(40);
    expect(sysui.isStatusLayerOpen()).toBe(false);
    step(200);
    step(200);

    // Tap first Hall card (carousel starts at x=40, y=208, card 226x244 -> center ~150, 310)
    sysui.drainHostEvents();
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 2, 150, 310)).toBe(true);
    step(40);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 2, 150, 310)).toBe(true);
    step(40);
    step(40);

    const events = sysui.drainHostEvents();
    const launch = events.find((e) => e.type === SysUiHostEventType.LAUNCH_APP);
    expect(launch).toBeDefined();
    expect(launch?.arg0).toBe(0);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.FOREGROUND);

    // Normal touch in Foreground passes through to Guest app (returns false)
    expect(sysui.supportsForwardedTouchQueue()).toBe(true);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 3, 400, 640)).toBe(false);
    expect(sysui.drainForwardedTouches()).toEqual([
      { phase: TouchPhase.MICROPIXEL_TOUCH_DOWN, id: 3, x: 400, y: 640 },
    ]);
    step(32);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 3, 400, 640)).toBe(false);
    expect(sysui.drainForwardedTouches()).toEqual([
      { phase: TouchPhase.MICROPIXEL_TOUCH_UP, id: 3, x: 400, y: 640 },
    ]);
    step(32);

    // Top-edge tap in Foreground (y < 128) buffers DOWN, then replays [DOWN, UP] on release (1:1 hardware parity)
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 11, 155, 44)).toBe(true);
    expect(sysui.drainForwardedTouches()).toEqual([]);
    step(32);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 11, 155, 44)).toBe(false);
    expect(sysui.drainForwardedTouches()).toEqual([
      { phase: TouchPhase.MICROPIXEL_TOUCH_DOWN, id: 11, x: 155, y: 44 },
      { phase: TouchPhase.MICROPIXEL_TOUCH_UP, id: 11, x: 155, y: 44 },
    ]);
    expect(sysui.isStatusLayerOpen()).toBe(false);
    step(32);

    // Top-edge horizontal drag rejects pull-down gesture and replays buffered DOWN + MOVE
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 12, 160, 48)).toBe(true);
    expect(sysui.drainForwardedTouches()).toEqual([]);
    step(32);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_MOVE, 12, 290, 50)).toBe(false);
    expect(sysui.drainForwardedTouches()).toEqual([
      { phase: TouchPhase.MICROPIXEL_TOUCH_DOWN, id: 12, x: 160, y: 48 },
      { phase: TouchPhase.MICROPIXEL_TOUCH_MOVE, id: 12, x: 290, y: 50 },
    ]);
    step(32);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 12, 290, 50)).toBe(false);
    expect(sysui.drainForwardedTouches()).toEqual([
      { phase: TouchPhase.MICROPIXEL_TOUCH_UP, id: 12, x: 290, y: 50 },
    ]);
    step(32);

    // Bottom-center tap (y >= 1205) buffers DOWN, then replays [DOWN, UP] on release
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 13, 400, 1240)).toBe(true);
    expect(sysui.drainForwardedTouches()).toEqual([]);
    step(32);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 13, 400, 1240)).toBe(false);
    expect(sysui.drainForwardedTouches()).toEqual([
      { phase: TouchPhase.MICROPIXEL_TOUCH_DOWN, id: 13, x: 400, y: 1240 },
      { phase: TouchPhase.MICROPIXEL_TOUCH_UP, id: 13, x: 400, y: 1240 },
    ]);
    step(32);

    // Top-edge pull-down in Foreground is intercepted and opens Status Layer over Guest (no leaked Guest touches)
    sysui.drainHostEvents();
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 4, 400, 14)).toBe(true);
    expect(sysui.drainForwardedTouches()).toEqual([]);
    step(40);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_MOVE, 4, 400, 220)).toBe(true);
    expect(sysui.drainForwardedTouches()).toEqual([]);
    step(40);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 4, 400, 240)).toBe(true);
    expect(sysui.drainForwardedTouches()).toEqual([]);
    step(40);
    expect(sysui.isStatusLayerOpen()).toBe(true);
    sysui.closeStatusLayer();
    step(40);
    expect(sysui.isStatusLayerOpen()).toBe(false);
    step(200);
    step(200);

    // Bottom-center swipe-up in Foreground emits SUSPEND_TO_HALL
    sysui.drainHostEvents();
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 5, 400, 1265)).toBe(true);
    step(40);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_MOVE, 5, 400, 1020)).toBe(true);
    step(40);
    expect(sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 5, 400, 1000)).toBe(true);
    step(40);
    expect(sysui.drainHostEvents().some((e) => e.type === SysUiHostEventType.SUSPEND_TO_HALL)).toBe(true);
    step(200);
    step(200);

    // Return to Hall with app 0 marked as running, then tap Stop button on card 0 (x=40+178+19=237, y=208+8+19=235)
    sysui.setRunningApp(0);
    sysui.enterHall();
    step(40);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.HALL);
    expect(sysui.takeDirtyRect()).not.toBeNull();

    sysui.drainHostEvents();
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 6, 237, 235);
    step(40);
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 6, 237, 235);
    step(40);
    step(40);
    const stopEv = sysui.drainHostEvents().find((e) => e.type === SysUiHostEventType.STOP_APP);
    expect(stopEv).toBeDefined();
    expect(stopEv?.arg0).toBe(0);
  });

  it("extracts built-in PNG/JPEG launch covers from .mpxsim archives", () => {
    const appsDir = path.resolve(THIS_DIR, "../../../../artifacts/apps");
    const blocksBytes = new Uint8Array(fs.readFileSync(path.join(appsDir, "blocks.mpxsim")));
    const blocksCover = extractMpxSimCover(blocksBytes);
    expect(blocksCover).not.toBeNull();
    expect(blocksCover?.format).toBe("png");
    expect(blocksCover?.bytes.subarray(0, 4)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

    const gravityBytes = new Uint8Array(fs.readFileSync(path.join(appsDir, "gravity-balls.mpxsim")));
    const gravityPkg = loadMpxSimArchive(gravityBytes, "gravity-balls.mpxsim");
    const gravityCover = findPackageCoverAsset(gravityPkg);
    expect(gravityCover).not.toBeNull();
    expect(gravityCover?.format).toBe("jpeg");
    expect(gravityCover?.bytes.subarray(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));

    const noCoverBytes = new Uint8Array(fs.readFileSync(path.join(appsDir, "chinese-demo.mpxsim")));
    expect(extractMpxSimCover(noCoverBytes)).toBeNull();
  });

  it("loads official MPXBNDL Noto language packs transactionally and renders zh-CN/zh-TW/ja-JP/ko-KR + perf HUD metrics", async () => {
    const { parseLanguagePackBundle } = await import("../control/language-pack-bundle.js");
    const fontsDir = path.resolve(THIS_DIR, "../../../../artifacts/fonts");
    const zhBundlePath = path.join(fontsDir, "micropixel.fonts.noto.zh-cn.bundle.bin");
    expect(fs.existsSync(zhBundlePath)).toBe(true);
    const zhParsed = parseLanguagePackBundle(new Uint8Array(fs.readFileSync(zhBundlePath)), "zh-CN");

    const sysui = SysUiWasmBridge.instantiate(new Uint8Array(fs.readFileSync(SYSUI_WASM_PATH)));

    let now = 32;
    const step = (ms = 32) => {
      now += ms;
      sysui.tick(now);
    };

    // Default English renders with built-in Latin fonts (no CJK pack installed)
    sysui.setLocale("en");
    step();
    const enFrame = new Uint8Array(sysui.copyFullRgba()!);

    // Apply real official zh-CN Noto language pack via transactional Prepare+Commit
    expect(sysui.applyLanguagePack("zh-CN", zhParsed.ttfBytes)).toBe(true);
    expect(sysui.getLanguageState().locale).toBe("zh-CN");
    step();
    const zhFrame = new Uint8Array(sysui.copyFullRgba()!);
    let diffPixels = 0;
    for (let i = 0; i < enFrame.length; i += 4) {
      if (enFrame[i] !== zhFrame[i] || enFrame[i + 1] !== zhFrame[i + 1] || enFrame[i + 2] !== zhFrame[i + 2]) {
        diffPixels++;
      }
    }
    expect(diffPixels).toBeGreaterThan(200);

    // Verify zh-TW, ja-JP, ko-KR official bundles apply cleanly and switching back to en clears fallback
    for (const [loc, file] of [
      ["zh-TW", "micropixel.fonts.noto.zh-tw.bundle.bin"],
      ["ja-JP", "micropixel.fonts.noto.ja-jp.bundle.bin"],
      ["ko-KR", "micropixel.fonts.noto.ko-kr.bundle.bin"],
    ] as const) {
      const parsed = parseLanguagePackBundle(new Uint8Array(fs.readFileSync(path.join(fontsDir, file))), loc);
      expect(sysui.applyLanguagePack(loc, parsed.ttfBytes)).toBe(true);
      expect(sysui.getLanguageState().locale).toBe(loc);
      step();
      expect(sysui.copyFullRgba()).not.toBeNull();
    }
    expect(sysui.applyLanguagePack("en", null)).toBe(true);
    expect(sysui.getLanguageState().locale).toBe("en");
    step();
    expect(sysui.copyFullRgba()?.byteLength).toBe(SYSUI_WIDTH * SYSUI_HEIGHT * 4);

    // Verify live perf metrics & performance overlay toggle
    expect(sysui.isPerfOverlayEnabled()).toBe(false);
    sysui.setPerfMetrics({ fps: 60, frameUs: 4200, linearMemKib: 512, frameCount: 120 });
    sysui.setPerfOverlay(true);
    step();
    expect(sysui.isPerfOverlayEnabled()).toBe(true);

    // Verify Wi-Fi and Auto-Sleep setters propagate cleanly
    sysui.setWifiEnabled(false, false);
    sysui.setAutoSleep(true, 10);
    step();
    expect(sysui.takeDirtyRect()).not.toBeNull();
  });

  it("supports Hall card long-press App Actions, AppManagement uninstall event, and running-app guard", () => {
    const sysui = SysUiWasmBridge.instantiate(new Uint8Array(fs.readFileSync(SYSUI_WASM_PATH)));
    const initialApps = [
      { id: "blocks", appId: "micropixel.blocks", title: "Juicy Blocks", version: "0.1.2", sizeKib: 686, externalStorage: false },
      { id: "user:custom.demo", appId: "custom.demo", title: "Custom Demo", version: "1.0.0", sizeKib: 320, externalStorage: true },
    ];
    sysui.setApps(initialApps);

    let now = 16;
    const step = (ms = 40) => {
      now += ms;
      sysui.tick(now);
    };
    const tap = (x: number, y: number) => {
      sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 1, x, y);
      step(40);
      sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 1, x, y);
      step(40);
      step(60);
    };

    step();
    step();
    expect(sysui.getActivePage()).toBe(SysUiActivePage.HALL);

    // 1. Long-press Hall card 1 (col 1: x=40+226+21..+226 -> center 400, y=310) -> opens App Actions sheet
    sysui.drainHostEvents();
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_DOWN, 2, 400, 310);
    for (let i = 0; i < 16; i++) step(40); // 640 ms hold > LVGL long-press threshold
    sysui.injectTouch(TouchPhase.MICROPIXEL_TOUCH_UP, 2, 400, 310);
    step(80);
    step(120);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.APP_MANAGEMENT);

    // 2. Tap Uninstall in Actions sheet (center 400, 1110) -> opens Confirmation sheet
    tap(400, 1110);
    step(120);
    expect(sysui.drainHostEvents().some((e) => e.type === SysUiHostEventType.UNINSTALL_APP)).toBe(false);

    // 3. Tap Uninstall in Confirmation sheet (center 400, 1110) -> emits UNINSTALL_APP for app index 1
    tap(400, 1110);
    const uninstallEv = sysui.drainHostEvents().find((e) => e.type === SysUiHostEventType.UNINSTALL_APP);
    expect(uninstallEv).toBeDefined();
    expect(uninstallEv?.arg0).toBe(1);

    // 4. Host updates app list -> returns cleanly to Hall with 1 remaining app
    sysui.setApps([initialApps[0]]);
    step(40);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.HALL);

    // 5. Uninstalling a currently suspended/running app via Settings -> App Management works cleanly
    sysui.setRunningApp(0);
    step(40);
    sysui.drainHostEvents();
    tap(668, 106); // Open Settings
    expect(sysui.getActivePage()).toBe(SysUiActivePage.SYSTEM_MENU);
    tap(400, 812); // Open App Management
    expect(sysui.getActivePage()).toBe(SysUiActivePage.APP_MANAGEMENT);
    tap(400, 240); // Tap first System Storage row (blocks)
    for (let i = 0; i < 8; i++) step(30);
    tap(400, 1110); // Tap Uninstall in Actions sheet
    for (let i = 0; i < 8; i++) step(30);
    tap(400, 1110); // Confirm Uninstall
    const secondUninstallEv = sysui.drainHostEvents().find((e) => e.type === SysUiHostEventType.UNINSTALL_APP);
    expect(secondUninstallEv).toBeDefined();
    expect(secondUninstallEv?.arg0).toBe(0);
    sysui.setRunningApp(-1);
    sysui.setApps([]);
    step(40);
    expect(sysui.getActivePage()).toBe(SysUiActivePage.APP_MANAGEMENT);
  });
});
