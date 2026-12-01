// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isMpxBundle, isStaticTrueTypeFont, parseLanguagePackBundle } from "../control/language-pack-bundle.js";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FONTS_DIR = path.resolve(THIS_DIR, "../../../../artifacts/fonts");

describe("MPXBNDL Component Language Pack parser", () => {
  const cases = [
    { locale: "zh-CN", file: "micropixel.fonts.noto.zh-cn.bundle.bin", appId: "micropixel.fonts.noto.zh-cn" },
    { locale: "zh-TW", file: "micropixel.fonts.noto.zh-tw.bundle.bin", appId: "micropixel.fonts.noto.zh-tw" },
    { locale: "ja-JP", file: "micropixel.fonts.noto.ja-jp.bundle.bin", appId: "micropixel.fonts.noto.ja-jp" },
    { locale: "ko-KR", file: "micropixel.fonts.noto.ko-kr.bundle.bin", appId: "micropixel.fonts.noto.ko-kr" },
  ];

  for (const tc of cases) {
    it(`parses and verifies official ${tc.locale} MPXBNDL bundle`, () => {
      const raw = new Uint8Array(fs.readFileSync(path.join(FONTS_DIR, tc.file)));
      expect(isMpxBundle(raw)).toBe(true);
      const parsed = parseLanguagePackBundle(raw, tc.locale);
      expect(parsed.appId).toBe(tc.appId);
      expect(parsed.languages).toContain(tc.locale);
      expect(parsed.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(parsed.ttfBytes.byteLength).toBeGreaterThan(500_000);
      expect(isStaticTrueTypeFont(parsed.ttfBytes)).toBe(true);
    });
  }

  it("rejects locale mismatch and corrupted section hash", () => {
    const raw = new Uint8Array(fs.readFileSync(path.join(FONTS_DIR, "micropixel.fonts.noto.zh-cn.bundle.bin")));
    expect(() => parseLanguagePackBundle(raw, "ja-JP")).toThrow(/not ja-JP/);

    const corrupted = raw.slice();
    corrupted[4096] ^= 0xff;
    expect(() => parseLanguagePackBundle(corrupted, "zh-CN")).toThrow(/hash mismatch/);
  });
});
