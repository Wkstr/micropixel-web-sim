#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Fetch official MicroPixel Noto language pack component bundles from micropixel.ai.

Downloads the exact signed MPXBNDL component packages that real MicroPixel devices
install for zh-CN, zh-TW, ja-JP, and ko-KR (English uses built-in Latin fonts and
requires no download), verifies SHA-256 and MPXBNDL header/metadata, and writes
artifacts/fonts/language-packs.json.
"""

from __future__ import annotations

import hashlib
import json
import struct
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
FONTS_DIR = REPO_ROOT / "artifacts" / "fonts"
STORE_APPS_URL = "https://micropixel.ai/api/v1/store/apps"
RELEASE_DOWNLOAD_TMPL = "https://micropixel.ai/api/v1/store/releases/{release_id}/download"

LOCALE_APP_IDS: list[tuple[str, str]] = [
    ("zh-CN", "micropixel.fonts.noto.zh-cn"),
    ("zh-TW", "micropixel.fonts.noto.zh-tw"),
    ("ja-JP", "micropixel.fonts.noto.ja-jp"),
    ("ko-KR", "micropixel.fonts.noto.ko-kr"),
]


def curl_get(url: str) -> bytes:
    return subprocess.check_output(["curl", "-fsSL", url])


def fnv1a32(data: bytes) -> int:
    h = 2166136261
    for b in data:
        h ^= b
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def verify_mpxbndl_font(data: bytes, expected_locale: str) -> dict:
    if len(data) < 128 or data[:8] != b"MPXBNDL\x00":
        raise ValueError("Invalid MPXBNDL magic")
    version, header_size, bundle_size, toc_offset = struct.unpack_from("<IIII", data, 8)
    if version != 1 or header_size != 128 or bundle_size > len(data):
        raise ValueError(f"Unsupported MPXBNDL header (version={version}, bundle_size={bundle_size}, len={len(data)})")
    app_id_len, section_count = struct.unpack_from("<II", data, 88)
    app_id = data[24 : 24 + app_id_len].decode("utf-8")
    meta_json = None
    font_size = 0
    for i in range(section_count):
        off = toc_offset + i * 48
        kind, sec_id, sec_off, sec_size, sec_hash, sec_fmt = struct.unpack_from("<IIIIII", data, off)
        payload = data[sec_off : sec_off + sec_size]
        if fnv1a32(payload) != sec_hash:
            raise ValueError(f"Section {i} FNV-1a hash mismatch")
        if kind == 3 and sec_fmt == 7:
            meta_json = json.loads(payload.decode("utf-8"))
        elif kind == 4 and sec_fmt == 11:
            font_size = sec_size
            if payload[:4] != b"\x00\x01\x00\x00":
                raise ValueError("Font section is not static TrueType (0x00010000)")
    if not meta_json or font_size == 0:
        raise ValueError("Missing metadata or static_ttf font section")
    langs = meta_json.get("languages") or []
    if expected_locale not in langs:
        raise ValueError(f"Bundle languages {langs} do not include {expected_locale}")
    return {"appId": app_id, "fontSizeBytes": font_size, "metadata": meta_json}


def main() -> int:
    FONTS_DIR.mkdir(parents=True, exist_ok=True)
    store = json.loads(curl_get(STORE_APPS_URL).decode("utf-8"))
    by_app_id = {a.get("appId"): a for a in store.get("apps", [])}

    manifest_packs: list[dict] = [
        {
            "locale": "en",
            "appId": "builtin.latin",
            "version": "1.0.0",
            "sizeBytes": 0,
            "sha256": "",
            "builtin": True,
        }
    ]

    for locale, app_id in LOCALE_APP_IDS:
        app = by_app_id.get(app_id)
        if not app:
            raise RuntimeError(f"Missing {app_id} in {STORE_APPS_URL}")
        active = [r for r in app.get("releases", []) if not r.get("withdrawn")]
        if not active:
            raise RuntimeError(f"No active release for {app_id}")
        rel = active[0]
        rel_id = rel["id"]
        expected_sha = rel["sha256"].lower()
        dl_url = RELEASE_DOWNLOAD_TMPL.format(release_id=rel_id)
        dest = FONTS_DIR / f"{app_id}.bundle.bin"

        if dest.is_file() and hashlib.sha256(dest.read_bytes()).hexdigest().lower() == expected_sha:
            raw = dest.read_bytes()
            print(f"[cached] {locale} ({app_id} v{rel['version']}): {len(raw)} bytes")
        else:
            print(f"[fetch]  {locale} ({app_id} v{rel['version']}) <- {dl_url}")
            raw = curl_get(dl_url)
            actual_sha = hashlib.sha256(raw).hexdigest().lower()
            if actual_sha != expected_sha:
                raise RuntimeError(f"SHA-256 mismatch for {app_id}: expected {expected_sha}, got {actual_sha}")
            dest.write_bytes(raw)

        info = verify_mpxbndl_font(raw, locale)
        print(f"         verified MPXBNDL: ttf={info['fontSizeBytes']} bytes, langs={info['metadata'].get('languages')}")
        manifest_packs.append(
            {
                "locale": locale,
                "appId": app_id,
                "version": rel["version"],
                "releaseId": rel_id,
                "sizeBytes": len(raw),
                "fontSizeBytes": info["fontSizeBytes"],
                "sha256": expected_sha,
                "url": f"./artifacts/fonts/{dest.name}",
                "upstreamUrl": dl_url,
                "builtin": False,
            }
        )

    manifest_path = FONTS_DIR / "language-packs.json"
    manifest_path.write_text(
        json.dumps({"schemaVersion": 1, "source": STORE_APPS_URL, "packs": manifest_packs}, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Wrote {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
