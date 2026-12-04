#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Stateless MicroPixel AOT & MPXBNDL Packager Service.

Converts a simulator package (.mpxsim ZIP) or raw Guest .wasm into a real
hardware-ready MPXBNDL (.bundle.bin) for ESP32-P4 (riscv32-ilp32f) or
ESP32-S3 (xtensa) using pinned wamrc 2.4.3.

Can run:
1) Standalone in the cloud (Docker / Railway / Fly.io / Render / VPS) so a
   public static Web Simulator page can deploy directly to USB hardware via
   Web Serial without requiring any local toolchain on the user's machine.
2) Embedded inside local server/sim_bridge.py for localhost development.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
import zipfile
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib import parse as urllib_parse

BUNDLE_MAGIC = b"MPXBNDL\x00"
BUNDLE_VERSION = 1
FRAMEWORK_ABI_VERSION = 1
PACKAGE_METADATA_VERSION = 1
CORE_ABI_VERSION = 2 << 16  # ABI 2.0 = 131072
EXTENT_ALIGNMENT = 64 * 1024
APP_ID_MAX_LENGTH = 64

HEADER_STRUCT = struct.Struct("<8sIIII64sIIIIIIIIII")
SECTION_STRUCT = struct.Struct("<IIIIIIIIIIII")

KIND_AOT = 1
KIND_ASSET = 2
KIND_APP_METADATA = 3
KIND_FONT = 4

FORMAT_AOT = 1
FORMAT_RAW_RGB888 = 2
FORMAT_JPEG = 3
FORMAT_PNG = 4
FORMAT_RAW_ARGB8888 = 5
FORMAT_UTF8 = 6
FORMAT_PACKAGE_METADATA_JSON = 7
FORMAT_FONT_CBIN = 8
FORMAT_OGG_OPUS = 9
FORMAT_RAW_RGB565 = 10
FORMAT_FONT_TTF = 11

ASSET_FORMATS: dict[str, int] = {
    "raw_rgb888": FORMAT_RAW_RGB888,
    "raw_bgr888": FORMAT_RAW_RGB888,
    "jpeg": FORMAT_JPEG,
    "jpg": FORMAT_JPEG,
    "png": FORMAT_PNG,
    "raw_argb8888": FORMAT_RAW_ARGB8888,
    "raw_bgra8888": FORMAT_RAW_ARGB8888,
    "utf8": FORMAT_UTF8,
    "font_cbin": FORMAT_FONT_CBIN,
    "ogg_opus": FORMAT_OGG_OPUS,
    "raw_rgb565": FORMAT_RAW_RGB565,
    "font_ttf": FORMAT_FONT_TTF,
}

AOT_TARGET_MASKS: dict[str, int] = {
    "riscv32-ilp32f": 1,
    "xtensa": 2,
}

AOT_TARGET_FLAGS: dict[str, tuple[str, ...]] = {
    "riscv32-ilp32f": (
        "--target=riscv32",
        "--target-abi=ilp32f",
        "--cpu=generic-rv32",
        "--cpu-features=+m,+a,+f,+c,+zicsr,+zifencei",
    ),
    "xtensa": (
        "--target=xtensa",
        "--cpu=esp32s3",
    ),
}

AOT_FLAG_THREADING_DECLARED = 1 << 0
AOT_FLAG_SHARED_MEMORY = 1 << 1
AOT_FLAG_PINNED_MEMORY = 1 << 3

MAX_UPLOAD_BYTES = 32 * 1024 * 1024  # 32 MiB
DEFAULT_COMPILE_TIMEOUT_S = 45.0


class PackagerError(Exception):
    def __init__(self, message: str, status: HTTPStatus = HTTPStatus.BAD_REQUEST) -> None:
        super().__init__(message)
        self.status = status


@dataclass(frozen=True)
class BundleAsset:
    name: str
    section_id: int
    format_name: str
    data: bytes
    width: int = 0
    height: int = 0


@dataclass(frozen=True)
class PackagedBundleResult:
    app_id: str
    title: str
    version: str
    target: str
    sha256: str
    bundle_bytes: bytes


def fnv1a32(data: bytes) -> int:
    h = 2166136261
    for b in data:
        h ^= b
        h = (h * 16777619) & 0xFFFFFFFF
    return h


def align_up(value: int, alignment: int) -> int:
    rem = value % alignment
    return value if rem == 0 else value + (alignment - rem)


def sanitize_app_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]", "_", raw.strip()).lower()
    cleaned = re.sub(r"^[^a-z]+", "", cleaned)
    if not cleaned:
        cleaned = "local.sim.app"
    if "." not in cleaned:
        cleaned = f"local.{cleaned}"
    return cleaned[:63]


def png_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        raise PackagerError("Invalid PNG asset header")
    w, h = struct.unpack_from(">II", data, 16)
    if w == 0 or h == 0:
        raise PackagerError("Invalid PNG dimensions")
    return w, h


def jpeg_dimensions(data: bytes) -> tuple[int, int]:
    if len(data) < 4 or data[:2] != b"\xff\xd8":
        raise PackagerError("Invalid JPEG asset header")
    i = 2
    n = len(data)
    sof_markers = {
        0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
        0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF,
    }
    while i + 3 < n:
        while i < n and data[i] != 0xFF:
            i += 1
        while i < n and data[i] == 0xFF:
            i += 1
        if i >= n:
            break
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
            continue
        if i + 2 > n:
            break
        seg_len = struct.unpack_from(">H", data, i)[0]
        if seg_len < 2 or i + seg_len > n:
            break
        if marker in sof_markers and seg_len >= 7:
            h, w = struct.unpack_from(">HH", data, i + 3)
            if w > 0 and h > 0:
                return w, h
        i += seg_len
    raise PackagerError("Could not parse JPEG dimensions")


def wasm_uses_shared_memory(wasm_bytes: bytes) -> bool:
    """Inspect WASM memory/import sections for shared memory flag (0x03)."""
    if len(wasm_bytes) < 8 or wasm_bytes[:4] != b"\x00asm":
        return False
    pos = 8
    n = len(wasm_bytes)

    def read_u32() -> int:
        nonlocal pos
        res = 0
        shift = 0
        while pos < n:
            b = wasm_bytes[pos]
            pos += 1
            res |= (b & 0x7F) << shift
            if (b & 0x80) == 0:
                return res
            shift += 7
        return res

    while pos < n:
        sec_id = wasm_bytes[pos]
        pos += 1
        sec_len = read_u32()
        sec_end = min(n, pos + sec_len)
        if sec_id == 5:  # Memory section
            count = read_u32()
            for _ in range(count):
                if pos >= sec_end:
                    break
                flags = wasm_bytes[pos]
                pos += 1
                _ = read_u32()
                if flags & 0x01:
                    _ = read_u32()
                if flags & 0x02:
                    return True
        elif sec_id == 2:  # Import section
            count = read_u32()
            for _ in range(count):
                if pos >= sec_end:
                    break
                mod_len = read_u32()
                pos += mod_len
                name_len = read_u32()
                pos += name_len
                if pos >= sec_end:
                    break
                kind = wasm_bytes[pos]
                pos += 1
                if kind == 0:  # func
                    _ = read_u32()
                elif kind == 1:  # table
                    pos += 1
                    fl = wasm_bytes[pos] if pos < sec_end else 0
                    pos += 1
                    _ = read_u32()
                    if fl & 0x01:
                        _ = read_u32()
                elif kind == 2:  # memory
                    fl = wasm_bytes[pos] if pos < sec_end else 0
                    pos += 1
                    _ = read_u32()
                    if fl & 0x01:
                        _ = read_u32()
                    if fl & 0x02:
                        return True
                elif kind == 3:  # global
                    pos += 2
        pos = sec_end
    return False


def detect_wamrc(target: str) -> str | None:
    """Locate wamrc binary for the given AOT target."""
    env_keys = ("XTENSA_WAMRC", "WAMRC") if target == "xtensa" else ("WAMRC",)
    for key in env_keys:
        val = os.environ.get(key, "").strip()
        if val and os.access(Path(val).expanduser(), os.X_OK):
            return str(Path(val).expanduser())

    candidates: list[str] = []
    if target == "xtensa":
        candidates.extend(["wamrc-xtensa", "/usr/local/bin/wamrc-xtensa"])
    else:
        candidates.extend(["wamrc-riscv32", "/usr/local/bin/wamrc-riscv32"])
    candidates.extend(["wamrc", "/usr/local/bin/wamrc"])

    for cand in candidates:
        resolved = shutil.which(cand) if "/" not in cand else (cand if os.access(cand, os.X_OK) else None)
        if resolved and os.access(resolved, os.X_OK):
            return resolved
    return None


def probe_packager_capabilities() -> dict[str, Any]:
    targets: list[str] = []
    wamrc_info: dict[str, dict[str, Any]] = {}
    for target in ("riscv32-ilp32f", "xtensa"):
        exe = detect_wamrc(target)
        if not exe:
            wamrc_info[target] = {"available": False}
            continue
        ver = ""
        try:
            proc = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=5, check=False)
            ver = (proc.stdout or proc.stderr or "").strip()
        except Exception:
            ver = "unknown"
        targets.append(target)
        wamrc_info[target] = {"available": True, "path": exe, "version": ver}
    return {
        "ok": True,
        "service": "micropixel-bundle-packager",
        "schemaVersion": 1,
        "targets": targets,
        "wamrc": wamrc_info,
    }


def compile_wasm_to_aot(
    wasm_bytes: bytes,
    target: str,
    *,
    shared_memory: bool = False,
    wamrc_path: str | None = None,
    timeout_s: float = DEFAULT_COMPILE_TIMEOUT_S,
) -> bytes:
    if target not in AOT_TARGET_FLAGS:
        raise PackagerError(f"Unsupported AOT target: {target!r} (expected riscv32-ilp32f or xtensa)")
    if len(wasm_bytes) < 8 or wasm_bytes[:4] != b"\x00asm":
        raise PackagerError("Input is not a valid WebAssembly module (missing \\0asm magic)")

    exe = wamrc_path or detect_wamrc(target)
    if not exe:
        raise PackagerError(
            f"wamrc compiler for target '{target}' is not installed on this packager host.",
            status=HTTPStatus.SERVICE_UNAVAILABLE,
        )

    size_level = "--size-level=0" if target == "xtensa" else "--size-level=3"
    cmd_flags = [
        *AOT_TARGET_FLAGS[target],
        "--bounds-checks=1",
        *(("--enable-multi-thread",) if shared_memory else ()),
        "--enable-memory-profiling",
        "--disable-ref-types",
        "--disable-simd",
        "--opt-level=3",
        size_level,
        "--call-stack-features=ip,func-idx",
        "--enable-dump-call-stack",
    ]

    with tempfile.TemporaryDirectory(prefix="mpx-pack-") as tmp:
        tmp_dir = Path(tmp)
        in_wasm = tmp_dir / "app.wasm"
        out_aot = tmp_dir / "app.aot"
        in_wasm.write_bytes(wasm_bytes)
        cmd = [exe, *cmd_flags, "-o", str(out_aot), str(in_wasm)]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s, check=False)
        except subprocess.TimeoutExpired as exc:
            raise PackagerError(
                f"wamrc timed out after {timeout_s:.0f}s",
                status=HTTPStatus.GATEWAY_TIMEOUT,
            ) from exc
        if proc.returncode != 0 or not out_aot.is_file():
            detail = (proc.stderr or proc.stdout or "").strip() or f"exit code {proc.returncode}"
            raise PackagerError(f"wamrc failed ({target}): {detail}", status=HTTPStatus.UNPROCESSABLE_ENTITY)
        aot_bytes = out_aot.read_bytes()
        if not aot_bytes:
            raise PackagerError("wamrc produced an empty AOT file", status=HTTPStatus.UNPROCESSABLE_ENTITY)
        return aot_bytes


def build_app_bundle_bytes(
    *,
    aot_bytes: bytes,
    target: str,
    app_id: str,
    title: str | dict[str, Any],
    version: str = "0.1.0",
    assets: list[BundleAsset] | None = None,
    launch_asset_name: str | None = None,
    pinned_memory: bool = False,
    shared_memory: bool = False,
) -> PackagedBundleResult:
    if target not in AOT_TARGET_MASKS:
        raise PackagerError(f"Unsupported AOT target: {target!r}")
    if not aot_bytes:
        raise PackagerError("AOT payload is empty")

    clean_app_id = sanitize_app_id(app_id)
    app_id_bytes = clean_app_id.encode("ascii")
    if len(app_id_bytes) > APP_ID_MAX_LENGTH:
        raise PackagerError("app_id exceeds 64 ASCII bytes")

    if isinstance(title, dict) and isinstance(title.get("values"), dict) and title["values"]:
        default_loc = str(title.get("default") or "en")
        title_values = {str(k): str(v) for k, v in title["values"].items() if isinstance(v, str) and v}
        display_title = title_values.get(default_loc) or next(iter(title_values.values()), clean_app_id)
        display_name_obj = {"default": default_loc, "values": title_values}
    else:
        display_title = str(title or clean_app_id).strip() or clean_app_id
        display_name_obj = {"default": "en", "values": {"en": display_title}}

    clean_version = version.strip() if isinstance(version, str) and re.fullmatch(r"\d+\.\d+\.\d+", version.strip()) else "0.1.0"

    meta_payload = json.dumps(
        {
            "schema_version": PACKAGE_METADATA_VERSION,
            "package_type": "app",
            "display_name": display_name_obj,
            "core_abi": CORE_ABI_VERSION,
            "version": clean_version,
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")

    # Build ordered section list: AOT, APP_METADATA, then ASSET/FONT sections
    sections: list[tuple[int, int, int, int, int, int, bytes]] = [
        (KIND_AOT, 0, FORMAT_AOT, 0, 0, 0, aot_bytes),
        (KIND_APP_METADATA, 0, FORMAT_PACKAGE_METADATA_JSON, 0, 0, 0, meta_payload),
    ]

    launch_asset_id = 0
    seen_ids: set[tuple[int, int]] = set()
    for asset in assets or []:
        fmt_key = asset.format_name.lower()
        fmt_id = ASSET_FORMATS.get(fmt_key)
        if fmt_id is None:
            continue
        kind = KIND_FONT if fmt_id in (FORMAT_FONT_CBIN, FORMAT_FONT_TTF) else KIND_ASSET
        w, h, stride = asset.width, asset.height, 0
        if fmt_id == FORMAT_PNG:
            w, h = png_dimensions(asset.data)
        elif fmt_id == FORMAT_JPEG:
            w, h = jpeg_dimensions(asset.data)
        elif fmt_id == FORMAT_RAW_RGB888:
            stride = w * 3
        elif fmt_id == FORMAT_RAW_ARGB8888:
            stride = w * 4
        elif fmt_id == FORMAT_RAW_RGB565:
            stride = w * 2
        elif fmt_id in (FORMAT_FONT_CBIN, FORMAT_FONT_TTF, FORMAT_OGG_OPUS, FORMAT_UTF8):
            w = h = stride = 0

        sec_id = asset.section_id or fnv1a32(asset.name.encode("utf-8"))
        if (kind, sec_id) in seen_ids:
            continue
        seen_ids.add((kind, sec_id))
        sections.append((kind, sec_id, fmt_id, w, h, stride, asset.data))
        if launch_asset_name and asset.name == launch_asset_name and fmt_id in (FORMAT_PNG, FORMAT_JPEG):
            launch_asset_id = sec_id

    aot_flags = AOT_FLAG_THREADING_DECLARED
    if shared_memory:
        aot_flags |= AOT_FLAG_SHARED_MEMORY
    if pinned_memory:
        aot_flags |= AOT_FLAG_PINNED_MEMORY
    aot_target_mask = AOT_TARGET_MASKS[target]

    toc_offset = HEADER_STRUCT.size
    cursor = align_up(toc_offset + len(sections) * SECTION_STRUCT.size, 64)
    toc_entries: list[bytes] = []
    placements: list[tuple[int, bytes]] = []

    for kind, sec_id, fmt_id, w, h, stride, payload in sections:
        cursor = align_up(cursor, 64)
        toc_entries.append(
            SECTION_STRUCT.pack(
                kind,
                sec_id,
                cursor,
                len(payload),
                fnv1a32(payload),
                fmt_id,
                w,
                h,
                stride,
                aot_flags if kind == KIND_AOT else 0,
                aot_target_mask if kind == KIND_AOT else 0,
                0,
            )
        )
        placements.append((cursor, payload))
        cursor += len(payload)

    bundle_size = align_up(cursor, EXTENT_ALIGNMENT)
    app_id_padded = app_id_bytes + bytes(APP_ID_MAX_LENGTH - len(app_id_bytes))

    header_no_hash = HEADER_STRUCT.pack(
        BUNDLE_MAGIC,
        BUNDLE_VERSION,
        HEADER_STRUCT.size,
        bundle_size,
        toc_offset,
        app_id_padded,
        len(app_id_bytes),
        len(sections),
        FRAMEWORK_ABI_VERSION,
        launch_asset_id,
        0,
        0,
        0,
        0,
        0,
        0,
    )
    header = HEADER_STRUCT.pack(
        BUNDLE_MAGIC,
        BUNDLE_VERSION,
        HEADER_STRUCT.size,
        bundle_size,
        toc_offset,
        app_id_padded,
        len(app_id_bytes),
        len(sections),
        FRAMEWORK_ABI_VERSION,
        launch_asset_id,
        fnv1a32(header_no_hash),
        0,
        0,
        0,
        0,
        0,
    )

    image = bytearray(bundle_size)
    image[: HEADER_STRUCT.size] = header
    for idx, entry in enumerate(toc_entries):
        start = toc_offset + idx * SECTION_STRUCT.size
        image[start : start + SECTION_STRUCT.size] = entry
    for off, payload in placements:
        image[off : off + len(payload)] = payload

    bundle_bytes = bytes(image)
    return PackagedBundleResult(
        app_id=clean_app_id,
        title=display_title,
        version=clean_version,
        target=target,
        sha256=hashlib.sha256(bundle_bytes).hexdigest(),
        bundle_bytes=bundle_bytes,
    )


def package_input_to_bundle(
    input_bytes: bytes,
    target: str,
    *,
    app_id_override: str | None = None,
    title_override: str | None = None,
    version_override: str | None = None,
    wamrc_path: str | None = None,
) -> PackagedBundleResult:
    """Convert .mpxsim ZIP or raw .wasm into a firmware-ready MPXBNDL .bundle.bin."""
    if not input_bytes:
        raise PackagerError("Empty request payload")
    if len(input_bytes) > MAX_UPLOAD_BYTES:
        raise PackagerError(f"Payload exceeds limit ({MAX_UPLOAD_BYTES} bytes)", HTTPStatus.REQUEST_ENTITY_TOO_LARGE)

    wasm_bytes: bytes
    app_id = app_id_override or "local.sim.app"
    title: str | dict[str, Any] = title_override or app_id
    version = version_override or "0.1.0"
    pinned_memory = False
    launch_asset_name: str | None = None
    assets: list[BundleAsset] = []

    if input_bytes[:4] == b"PK\x03\x04":
        try:
            with zipfile.ZipFile(io.BytesIO(input_bytes), "r") as zf:
                names = set(zf.namelist())
                if "manifest.json" not in names:
                    raise PackagerError(".mpxsim archive missing manifest.json")
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                wasm_entry = str(manifest.get("wasm") or "app.wasm")
                if wasm_entry not in names:
                    raise PackagerError(f".mpxsim archive missing {wasm_entry}")
                wasm_bytes = zf.read(wasm_entry)
                app_id = app_id_override or str(manifest.get("app_id") or app_id)
                title = title_override or manifest.get("title") or app_id
                version = version_override or str(manifest.get("version") or version)
                pinned_memory = bool(manifest.get("pinned_memory", False))
                launch_asset_name = manifest.get("launch_asset") or None
                for item in manifest.get("assets") or []:
                    asset_path = str(item.get("path") or "")
                    if not asset_path or asset_path not in names:
                        continue
                    asset_name = str(item.get("name") or Path(asset_path).stem)
                    asset_fmt = str(item.get("format") or Path(asset_path).suffix.lstrip(".")).lower()
                    asset_id = int(item.get("id") or fnv1a32(asset_name.encode("utf-8")))
                    assets.append(
                        BundleAsset(
                            name=asset_name,
                            section_id=asset_id,
                            format_name=asset_fmt,
                            data=zf.read(asset_path),
                            width=int(item.get("width") or 0),
                            height=int(item.get("height") or 0),
                        )
                    )
        except zipfile.BadZipFile as exc:
            raise PackagerError(f"Corrupt .mpxsim ZIP archive: {exc}") from exc
    elif input_bytes[:4] == b"\x00asm":
        wasm_bytes = input_bytes
    else:
        raise PackagerError("Unsupported input format: expected .mpxsim (ZIP) or raw .wasm")

    shared_memory = wasm_uses_shared_memory(wasm_bytes)
    aot_bytes = compile_wasm_to_aot(
        wasm_bytes,
        target,
        shared_memory=shared_memory,
        wamrc_path=wamrc_path,
    )
    return build_app_bundle_bytes(
        aot_bytes=aot_bytes,
        target=target,
        app_id=app_id,
        title=title,
        version=version,
        assets=assets,
        launch_asset_name=launch_asset_name,
        pinned_memory=pinned_memory,
        shared_memory=shared_memory,
    )


def create_packager_server(
    host: str = "0.0.0.0",
    port: int = 8080,
    cors_origin: str = "*",
) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            print(f"[packager] {self.address_string()} - {fmt % args}", flush=True)

        def _send_cors_headers(self) -> None:
            self.send_header("Access-Control-Allow-Origin", cors_origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Content-Type, X-MicroPixel-Target, X-MicroPixel-App-Id, X-MicroPixel-Title, X-MicroPixel-Version",
            )
            self.send_header(
                "Access-Control-Expose-Headers",
                "X-MicroPixel-App-Id, X-MicroPixel-Target, X-MicroPixel-Version, X-MicroPixel-Sha256, Content-Disposition",
            )
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")

        def _send_json(self, obj: Any, status: HTTPStatus = HTTPStatus.OK) -> None:
            payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(int(status))
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(int(HTTPStatus.NO_CONTENT))
            self._send_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            route = urllib_parse.urlparse(self.path).path
            if route in ("/", "/health", "/api/v1/health"):
                self._send_json(probe_packager_capabilities())
                return
            self._send_json({"error": f"Not found: {route}"}, HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib_parse.urlparse(self.path)
            if parsed.path not in ("/api/v1/package", "/package"):
                self._send_json({"error": f"Unknown endpoint: {parsed.path}"}, HTTPStatus.NOT_FOUND)
                return

            qs = urllib_parse.parse_qs(parsed.query)
            target = (
                qs.get("target", [""])[0]
                or self.headers.get("X-MicroPixel-Target", "")
                or "riscv32-ilp32f"
            ).strip()
            app_id = (qs.get("appId", [""])[0] or self.headers.get("X-MicroPixel-App-Id", "")).strip() or None
            title = (qs.get("title", [""])[0] or self.headers.get("X-MicroPixel-Title", "")).strip() or None
            version = (qs.get("version", [""])[0] or self.headers.get("X-MicroPixel-Version", "")).strip() or None

            length = int(self.headers.get("Content-Length", "0") or "0")
            if length <= 0:
                self._send_json({"error": "Empty request body"}, HTTPStatus.BAD_REQUEST)
                return
            if length > MAX_UPLOAD_BYTES:
                self._send_json(
                    {"error": f"Payload too large (max {MAX_UPLOAD_BYTES} bytes)"},
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                )
                return

            raw = self.rfile.read(length)
            try:
                result = package_input_to_bundle(
                    raw,
                    target=target,
                    app_id_override=app_id,
                    title_override=title,
                    version_override=version,
                )
            except PackagerError as exc:
                self._send_json({"error": str(exc)}, exc.status)
                return
            except Exception as exc:
                self._send_json({"error": f"Internal packager error: {exc}"}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return

            filename = f"{result.app_id}-{result.version}-{result.target}.bundle.bin"
            self.send_response(int(HTTPStatus.OK))
            self._send_cors_headers()
            self.send_header("Content-Type", "application/vnd.micropixel.app")
            self.send_header("Content-Length", str(len(result.bundle_bytes)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
            self.send_header("X-MicroPixel-App-Id", result.app_id)
            self.send_header("X-MicroPixel-Target", result.target)
            self.send_header("X-MicroPixel-Version", result.version)
            self.send_header("X-MicroPixel-Sha256", result.sha256)
            self.end_headers()
            self.wfile.write(result.bundle_bytes)

    return ThreadingHTTPServer((host, port), Handler)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default=os.environ.get("HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")))
    parser.add_argument("--cors-origin", default=os.environ.get("PACKAGER_CORS_ORIGIN", "*"))
    args = parser.parse_args(argv)

    httpd = create_packager_server(host=args.host, port=args.port, cors_origin=args.cors_origin)
    caps = probe_packager_capabilities()
    print(f"MicroPixel Bundle Packager listening on http://{args.host}:{args.port} targets={caps['targets']}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.shutdown()
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
