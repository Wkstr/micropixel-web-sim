// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { formatHostMessage, resolveHostLang } from "./i18n.js";

describe("Host UI Bilingual i18n", () => {
  it("resolves zh-CN / zh-TW to zh and other locales to en", () => {
    expect(resolveHostLang("zh-CN")).toBe("zh");
    expect(resolveHostLang("zh-TW")).toBe("zh");
    expect(resolveHostLang("en")).toBe("en");
    expect(resolveHostLang("ja-JP")).toBe("en");
    expect(resolveHostLang("ko-KR")).toBe("en");
  });

  it("interpolates placeholders accurately in English and Chinese", () => {
    expect(formatHostMessage("en", "storageAppsBadge", { count: 2, kib: 512 })).toBe("2 user · 512 KiB");
    expect(formatHostMessage("zh", "storageAppsBadge", { count: 2, kib: 512 })).toBe("2 个用户应用 · 512 KiB");
    expect(formatHostMessage("zh", "toastInstalled", { title: "Snake", kib: 975 })).toContain("Snake");
    expect(formatHostMessage("en", "restoreBuiltins", { count: 3 })).toBe("Restore Built-ins (3)");
    expect(formatHostMessage("zh", "restoreBuiltins", { count: 3 })).toBe("恢复内置应用 (3)");
  });
});
