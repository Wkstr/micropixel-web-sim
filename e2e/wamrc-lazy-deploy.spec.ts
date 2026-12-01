// SPDX-License-Identifier: Apache-2.0
// E2E verification for strict lazy-loading, Cache Storage persistence, and real in-browser
// RISC-V AOT (.bundle.bin) compilation using wamrc-riscv32.wasm.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { isMpxBundle, parseAppBundleHeader } from "../packages/sim-core/dist/index.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WAMRC_WASM_PATH = path.resolve(THIS_DIR, "../artifacts/wamrc/wamrc-riscv32.wasm");

test.describe("In-browser wamrc-riscv32.wasm lazy-loading & Cache Storage", () => {
  test.skip(!fs.existsSync(WAMRC_WASM_PATH), "artifacts/wamrc/wamrc-riscv32.wasm not built yet");

  test("does not fetch wamrc on startup, lazy-downloads & caches on first compile, and hits cache on reload", async ({
    page,
  }) => {
    test.setTimeout(120_000);

    const wamrcRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("wamrc-riscv32")) {
        wamrcRequests.push(req.url());
      }
    });

    // 1. Cold page boot — ZERO network requests for wamrc-riscv32.*
    await page.goto("/");
    await expect(page.locator("#board-select")).toHaveValue("reterminal-d1001");
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await page.waitForTimeout(500);
    expect(wamrcRequests).toHaveLength(0);

    // 2. Open Deploy modal — still ZERO network requests (checks Cache Storage locally only)
    await page.locator("#btn-deploy").click();
    await expect(page.locator("#deploy-modal")).toBeVisible();
    await expect(page.locator("#deploy-target-select")).toHaveValue("riscv32-ilp32f");
    await expect(page.locator(".deploy-packager-summary .badge.ok")).toBeVisible();
    await page.waitForTimeout(300);
    expect(wamrcRequests).toHaveLength(0);

    // 3. Select snake and click "Export .bundle.bin" — triggers lazy download + in-browser LLVM AOT compile
    await page.locator("#deploy-app-select").selectOption("snake");
    const downloadPromise = page.waitForEvent("download", { timeout: 90_000 });
    await page.locator("#btn-deploy-export").click();
    const download = await downloadPromise;

    expect(download.suggestedFilename()).toMatch(/snake.*riscv32-ilp32f\.bundle\.bin$/);
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const bundleBytes = new Uint8Array(fs.readFileSync(downloadedPath!));

    // Verify valid MPXBNDL v1 binary with valid FNV-1a hashes and RISC-V target mask
    expect(isMpxBundle(bundleBytes)).toBe(true);
    expect(bundleBytes.byteLength % 65536).toBe(0);
    const header = parseAppBundleHeader(bundleBytes);
    expect(header.appId).toContain("snake");
    expect(header.target).toBe("riscv32-ilp32f");

    // First compile must have fetched wamrc-riscv32.mjs and wamrc-riscv32.wasm once
    expect(wamrcRequests.some((u) => u.endsWith("wamrc-riscv32.wasm"))).toBe(true);
    expect(wamrcRequests.some((u) => u.endsWith("wamrc-riscv32.mjs"))).toBe(true);

    // Clear Cache button should now appear because compiler is cached in Cache Storage
    await expect(page.locator("#btn-wamrc-clear-cache")).toBeAttached();

    // 4. Reload page and compile again — must hit Cache Storage with ZERO network requests for wamrc-riscv32.*
    wamrcRequests.length = 0;
    await page.reload();
    await expect(page.locator("#status-badge")).toHaveText("hall");
    await page.locator("#btn-deploy").click();
    await expect(page.locator("#deploy-modal")).toBeVisible();
    await expect(page.locator("#btn-wamrc-clear-cache")).toBeAttached();

    await page.locator("#deploy-app-select").selectOption("snake");
    const download2Promise = page.waitForEvent("download", { timeout: 60_000 });
    await page.locator("#btn-deploy-export").click();
    const download2 = await download2Promise;
    const bundleBytes2 = new Uint8Array(fs.readFileSync((await download2.path())!));
    expect(Buffer.from(bundleBytes2).equals(Buffer.from(bundleBytes))).toBe(true);
    expect(wamrcRequests).toHaveLength(0);

    // 5. Clearing cache removes the entry cleanly
    await page.locator(".deploy-packager-summary").click();
    await page.locator("#btn-wamrc-clear-cache").click();
    await expect(page.locator("#btn-wamrc-clear-cache")).toHaveCount(0);
  });
});
