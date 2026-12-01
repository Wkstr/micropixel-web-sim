// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_SETTINGS, normalizeSystemSettings } from "./storage-idb.js";

describe("System Settings Normalization", () => {
  it("returns clean defaults for null or empty input", () => {
    expect(normalizeSystemSettings(null)).toEqual(DEFAULT_SYSTEM_SETTINGS);
    expect(normalizeSystemSettings({})).toEqual(DEFAULT_SYSTEM_SETTINGS);
  });

  it("clamps numeric ranges, validates locales/timeouts, and deduplicates hidden built-ins", () => {
    const normalized = normalizeSystemSettings({
      hostUiLang: "zh-CN",
      locale: "zh-CN",
      packagerUrl: "https://pack.example.com/",
      themeMode: 99,
      brightness: -20,
      volumePercent: 145.6,
      muted: true,
      wifiEnabled: false,
      autoSleepEnabled: false,
      autoSleepMinutes: 15,
      perfOverlayEnabled: true,
      hiddenBuiltinAppIds: ["blocks", "", "snake", "blocks"],
    });

    expect(normalized).toEqual({
      hostUiLang: "zh-CN",
      locale: "zh-CN",
      packagerUrl: "https://pack.example.com",
      themeMode: 2,
      brightness: 0,
      volumePercent: 100,
      muted: true,
      wifiEnabled: false,
      autoSleepEnabled: false,
      autoSleepMinutes: 15,
      perfOverlayEnabled: true,
      hiddenBuiltinAppIds: ["blocks", "snake"],
    });
  });

  it("falls back for unknown locale and invalid auto-sleep interval", () => {
    const normalized = normalizeSystemSettings({
      locale: "fr-FR",
      autoSleepMinutes: 7,
      themeMode: Number.NaN,
    });
    expect(normalized.locale).toBe("en");
    expect(normalized.autoSleepMinutes).toBe(5);
    expect(normalized.themeMode).toBe(0);
  });
});
