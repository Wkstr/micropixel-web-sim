#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Local dev server, file-watching incremental builder, and HTTP control bridge for MicroPixel Web Simulator.

Serves the built Web Simulator static bundle with COOP/COEP/CORP headers so SharedArrayBuffer
is active, optionally watches a local MicroPixel C++23 Guest App project for automatic
incremental `.mpxsim` rebuilds + browser hot-reloads (without requiring `wamrc`), and exposes
a local control API consumed by AI coding agents (MCP), CLI tools, and `tools/micropixel --transport sim`.
"""

from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import queue
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

WEB_SIM_ROOT = Path(__file__).resolve().parent.parent
WEB_DIST_DIR = WEB_SIM_ROOT / "apps" / "web" / "dist"
ARTIFACTS_ROOT = WEB_SIM_ROOT / "artifacts"
BUILD_ROOT = WEB_SIM_ROOT / "build"

SESSION_FILE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel" / "sim-session.json"

WATCH_IGNORED_DIRS = frozenset({
    ".git",
    ".hg",
    ".svn",
    "build",
    "dist",
    "artifacts",
    "generated",
    "node_modules",
    "managed_components",
    "__pycache__",
})
WATCH_EXTENSIONS = frozenset({
    ".lua",
    ".c",
    ".cc",
    ".cpp",
    ".cxx",
    ".h",
    ".hh",
    ".hpp",
    ".hxx",
    ".json",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".ogg",
    ".opus",
    ".ttf",
    ".cbin",
    ".bin",
})


def _add_isolation_headers(handler: BaseHTTPRequestHandler) -> None:
    handler.send_header("Cross-Origin-Opener-Policy", "same-origin")
    handler.send_header("Cross-Origin-Embedder-Policy", "require-corp")
    handler.send_header("Cross-Origin-Resource-Policy", "same-origin")
    handler.send_header("Cache-Control", "no-store")


def find_micropixel_cli(mp_root: Path) -> Path:
    """Locate the MicroPixel CLI script inside either a full repo (`tools/micropixel`) or standalone SDK archive (`micropixel`)."""
    for rel in ("tools/micropixel", "micropixel"):
        cand = mp_root / rel
        if cand.is_file():
            return cand.resolve()
    raise RuntimeError(f"MicroPixel CLI not found under {mp_root} (expected tools/micropixel or micropixel)")


def resolve_micropixel_root(explicit: Path | None = None) -> Path:
    candidates: list[Path] = []
    if explicit is not None:
        candidates.append(explicit.expanduser())
    env_root = os.environ.get("MICROPIXEL_ROOT", "").strip()
    if env_root:
        candidates.append(Path(env_root).expanduser())
    cache_base = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel"
    candidates.extend([
        WEB_SIM_ROOT.parent / "micropixel",
        BUILD_ROOT / "toolchain" / "micropixel-sdk",
        cache_base / "sdk",
    ])
    for cand in candidates:
        if (cand / "tools" / "micropixel").is_file() or (cand / "micropixel").is_file():
            return cand.resolve()
    raise RuntimeError(
        "Cannot locate MicroPixel SDK. Run `python3 scripts/vibe.py setup` to auto-download it, "
        "or set MICROPIXEL_ROOT / pass --micropixel-root."
    )


def _project_slug(project_dir: Path) -> str:
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", project_dir.name).strip("-").lower() or "app"
    digest = hashlib.sha256(str(project_dir.resolve()).encode("utf-8")).hexdigest()[:8]
    return f"{slug}-{digest}"


def snapshot_project_files(project_dir: Path) -> dict[str, tuple[int, int]]:
    """Return {relpath: (mtime_ns, size)} for all source/manifest/asset files in project_dir."""
    snap: dict[str, tuple[int, int]] = {}
    if not project_dir.is_dir():
        return snap
    for root, dirs, files in os.walk(project_dir):
        dirs[:] = sorted(
            d for d in dirs if d not in WATCH_IGNORED_DIRS and not d.startswith(".") and not d.startswith("cmake-build-")
        )
        root_path = Path(root)
        for fname in sorted(files):
            if fname.startswith("."):
                continue
            fpath = root_path / fname
            if fpath.suffix.lower() not in WATCH_EXTENSIONS:
                continue
            try:
                st = fpath.stat()
            except OSError:
                continue
            rel = fpath.relative_to(project_dir).as_posix()
            snap[rel] = (st.st_mtime_ns, st.st_size)
    return snap


POCKET_SDK_JSON_PATH = ARTIFACTS_ROOT / "pocket-codecraft-sdk.json"
MAX_CCLP_SOURCE_BYTES = 262144
MAX_CCLP_PACKAGE_BYTES = 524288
MAX_CCLP_MODULES = 64


def is_lua_project(project_dir: Path) -> bool:
    """Return True if project_dir is a zero-compile Pocket Lua (.lua / .ccapp) app."""
    if (project_dir / "lua" / "main.lua").is_file() or (project_dir / "main.lua").is_file():
        return True
    for name in ("app.json", "manifest.json"):
        mp = project_dir / name
        if mp.is_file():
            try:
                data = json.loads(mp.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    if str(data.get("runtime", "")).lower() == "lua":
                        return True
                    if str(data.get("format", "")).lower() in ("ccapp", "cclp", "lua"):
                        return True
                    if str(data.get("entry", "")).endswith((".lua.bundle", ".luap", ".lua")):
                        return True
            except Exception:
                pass
    return False


def _sanitize_lua_app_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", raw).strip("._-").lower()
    if not cleaned:
        return "local.lua_app"
    if "." not in cleaned:
        return f"local.{cleaned}"
    return cleaned[:48]


def init_lua_project(
    directory: Path,
    *,
    app_id: str | None = None,
    title: str | None = None,
    version: str = "0.1.0",
    surface: str = "portrait",
) -> dict[str, Any]:
    """Scaffold a zero-compile Pocket Lua 5.4.9 app (app.json + lua/main.lua) for D1001 & XIAO Pocket."""
    target_dir = directory.expanduser().resolve()
    lua_dir = target_dir / "lua"
    lua_dir.mkdir(parents=True, exist_ok=True)

    slug = re.sub(r"[^a-zA-Z0-9_]+", "_", target_dir.name).strip("_").lower() or "lua_app"
    resolved_id = _sanitize_lua_app_id(app_id or f"local.{slug}")
    resolved_title = (title or target_dir.name.replace("-", " ").replace("_", " ").title()).strip() or "Pocket Lua App"
    norm_surface = surface.lower().strip() if surface else "portrait"
    if norm_surface not in ("portrait", "square", "landscape"):
        norm_surface = "portrait"

    manifest = {
        "formatVersion": 4,
        "abi": 1,
        "runtime": "lua",
        "id": resolved_id,
        "name": resolved_title,
        "version": version or "0.1.0",
        "entry": "app.lua.bundle",
        "surface": norm_surface,
        "targets": ["d1001", "pocket"],
        "capabilities": {
            "required": ["display.surface@1"],
            "optional": ["input.gestures@1", "imu.sample@1", "audio.playback@1", "storage.kv@1"],
        },
        "resources": {
            "heapBytes": 262144,
            "timers": 8,
            "eventBytes": 4096,
        },
        "description": f"{resolved_title} (zero-compile Pocket Lua app)",
    }

    manifest_path = target_dir / "app.json"
    main_lua_path = lua_dir / "main.lua"
    if not manifest_path.exists():
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    if not main_lua_path.exists():
        title_escaped = resolved_title.replace("\\", "\\\\").replace("'", "\\'")
        starter_lua = f"""local cc = require('codecraft')
local ui = require('codecraft.ui')

local taps = 0
local last_event = 'Tap or swipe anywhere'

local function surface_size()
    local s = cc.surface or {{ width = 480, height = 480 }}
    return s.width or 480, s.height or 480
end

local function render()
    local w, h = surface_size()
    local canvas_w = math.max(240, w - 48)
    local canvas_h = math.max(180, math.min(360, math.floor(h * 0.38)))
    local card = ui.canvas(canvas_w, canvas_h)
    card.rect(0, 0, canvas_w, canvas_h, true, ui.rgb(20, 28, 40))
    card.rect(0, 0, canvas_w, canvas_h, false, ui.rgb(58, 128, 224))
    card.text(20, 24, 'Zero-Compile Lua 5.4', 22, ui.rgb(122, 210, 255))
    card.text(20, 62, 'Surface: ' .. tostring(w) .. 'x' .. tostring(h), 18, ui.rgb(180, 200, 220))
    card.text(20, 98, 'Taps: ' .. tostring(taps), 26, ui.rgb(86, 232, 168))
    card.text(20, canvas_h - 40, last_event, 16, ui.rgb(156, 176, 200))

    local root = ui.column({{
        ui.text('{title_escaped}', 28, {{ align = 1, bold = true }}).fill(),
        ui.space(12),
        card,
        ui.space(12),
        ui.gauge(math.min(taps, 10), 0, 10, 'Progress (' .. tostring(math.min(taps, 10)) .. '/10)'),
        ui.expand(1),
        ui.text('Edit lua/main.lua for instant reload', 16, {{ align = 1 }}).fill(),
    }}, {{ padding = 24, gap = 10, cross_align = 3 }})
    root.fill()
    return root
end

return cc.app({{
    on_start = function()
        cc.log('{title_escaped} started (Lua zero-compile)')
    end,
    on_input = function(event)
        if event.input_kind == 1 then
            taps = taps + 1
            last_event = 'Tap at (' .. tostring(event.x or 0) .. ', ' .. tostring(event.y or 0) .. ')'
            cc.invalidate()
        elseif event.input_kind == 2 and (event.code or 0) > 0 then
            local dirs = {{ [1] = 'Left', [2] = 'Right', [3] = 'Up', [4] = 'Down' }}
            last_event = 'Swipe ' .. (dirs[event.code] or tostring(event.code))
            cc.invalidate()
        end
    end,
    render = render,
    refresh_hint = 1,
}})
"""
        main_lua_path.write_text(starter_lua, encoding="utf-8")

    return {
        "ok": True,
        "runtime": "lua",
        "directory": str(target_dir),
        "manifestPath": str(manifest_path),
        "mainSourcePath": str(main_lua_path),
        "appId": resolved_id,
        "title": resolved_title,
        "surface": norm_surface,
    }


def _pack_cclp_bytes(lua_modules: dict[str, bytes], assets: dict[str, bytes] | None = None) -> bytes:
    """Deterministic CCLP v1/v2 builder matching packages/sim-core/src/pocket/ccapp.ts byte-for-byte."""
    combined: dict[str, tuple[bytes, bool]] = {}
    for name, raw in lua_modules.items():
        if not raw:
            raise ValueError(f"Empty Lua module: {name}")
        combined[name] = (raw, False)
    has_assets = False
    for name, raw in (assets or {}).items():
        key = name if name.startswith("assets/") else f"assets/{name}"
        if not raw:
            raise ValueError(f"Empty asset: {key}")
        combined[key] = (raw, True)
        has_assets = True

    if not combined or len(combined) > MAX_CCLP_MODULES:
        raise ValueError(f"CCLP module count must be 1..{MAX_CCLP_MODULES} (got {len(combined)})")

    ordered = sorted(combined.keys())
    encoded_paths = [p.encode("utf-8") for p in ordered]
    index_bytes = sum(44 + len(ep) for ep in encoded_paths)
    source_bytes = sum(len(combined[p][0]) for p in ordered if not combined[p][1])
    payload_bytes = sum(len(combined[p][0]) for p in ordered)
    total = 16 + index_bytes + payload_bytes
    if source_bytes > MAX_CCLP_SOURCE_BYTES or total > MAX_CCLP_PACKAGE_BYTES:
        raise ValueError(f"CCLP exceeds limits (source={source_bytes}, total={total})")

    out = bytearray(total)
    out[0:4] = b"CCLP"
    struct.pack_into("<HHII", out, 4, 2 if has_assets else 1, len(ordered), index_bytes, total)

    rec_cursor = 16
    data_cursor = 16 + index_bytes
    for name, path_bytes in zip(ordered, encoded_paths):
        raw, _is_asset = combined[name]
        digest = hashlib.sha256(raw).digest()
        struct.pack_into("<HHII", out, rec_cursor, len(path_bytes), 0, data_cursor, len(raw))
        out[rec_cursor + 12 : rec_cursor + 44] = digest
        out[rec_cursor + 44 : rec_cursor + 44 + len(path_bytes)] = path_bytes
        out[data_cursor : data_cursor + len(raw)] = raw
        rec_cursor += 44 + len(path_bytes)
        data_cursor += len(raw)

    return bytes(out)


def pack_lua_project_to_ccapp(
    project_dir: Path,
    *,
    output_path: Path | None = None,
) -> dict[str, Any]:
    """Zero-compile packager: bundles app.json + lua/**/*.lua + CodeCraft SDK into a .ccapp archive (<5 ms)."""
    t0 = time.monotonic()
    proj = project_dir.expanduser().resolve()

    if not POCKET_SDK_JSON_PATH.is_file():
        return {
            "ok": False,
            "runtime": "lua",
            "projectDir": str(proj),
            "error": f"Missing bundled CodeCraft SDK at {POCKET_SDK_JSON_PATH}",
            "buildMs": int((time.monotonic() - t0) * 1000),
        }

    try:
        base_sdk_raw = json.loads(POCKET_SDK_JSON_PATH.read_text(encoding="utf-8"))
        if not isinstance(base_sdk_raw, dict):
            raise ValueError("pocket-codecraft-sdk.json must be a JSON object")
        lua_modules: dict[str, bytes] = {
            str(k): str(v).encode("utf-8") for k, v in base_sdk_raw.items()
        }

        manifest_src: dict[str, Any] = {}
        for mname in ("app.json", "manifest.json"):
            mpath = proj / mname
            if mpath.is_file():
                parsed = json.loads(mpath.read_text(encoding="utf-8"))
                if isinstance(parsed, dict):
                    manifest_src = parsed
                break

        lua_dir = proj / "lua"
        found_user_lua = False
        if lua_dir.is_dir():
            for lpath in sorted(lua_dir.rglob("*.lua")):
                rel = lpath.relative_to(proj).as_posix()
                lua_modules[rel] = lpath.read_bytes()
                found_user_lua = True
        if (proj / "main.lua").is_file() and "lua/main.lua" not in lua_modules:
            lua_modules["lua/main.lua"] = (proj / "main.lua").read_bytes()
            found_user_lua = True
        if not found_user_lua or "lua/main.lua" not in lua_modules:
            raise ValueError(f"Lua project requires lua/main.lua (or main.lua) under {proj}")

        assets: dict[str, bytes] = {}
        assets_dir = proj / "assets"
        if assets_dir.is_dir():
            for apath in sorted(assets_dir.rglob("*")):
                if apath.is_file() and not apath.name.startswith("."):
                    rel = apath.relative_to(proj).as_posix()
                    raw = apath.read_bytes()
                    if raw:
                        assets[rel] = raw

        cclp_bytes = _pack_cclp_bytes(lua_modules, assets)

        app_id = _sanitize_lua_app_id(str(manifest_src.get("id") or manifest_src.get("app_id") or f"local.{proj.name}"))
        title = str(manifest_src.get("name") or manifest_src.get("title") or proj.name).strip() or proj.name
        version = str(manifest_src.get("version") or "0.1.0").strip() or "0.1.0"
        surface = str(manifest_src.get("surface") or "portrait").strip().lower()
        if surface not in ("portrait", "square", "landscape"):
            surface = "portrait"
        targets = manifest_src.get("targets")
        if not isinstance(targets, list) or not targets:
            targets = ["d1001", "pocket"]
        entry_name = "app.lua.bundle"
        caps = manifest_src.get("capabilities")
        if not isinstance(caps, dict):
            caps = {"required": ["display.surface@1"], "optional": []}

        manifest: dict[str, Any] = {
            "formatVersion": 4,
            "abi": 1,
            "runtime": "lua",
            "id": app_id,
            "name": title,
            "version": version,
            "entry": entry_name,
            "surface": surface,
            "targets": targets,
            "capabilities": caps,
            "resources": {
                "sourceBytes": sum(len(v) for v in lua_modules.values()),
                "moduleCount": len(lua_modules),
                "heapBytes": int((manifest_src.get("resources") or {}).get("heapBytes", 262144)),
                "timers": int((manifest_src.get("resources") or {}).get("timers", 8)),
                "eventBytes": int((manifest_src.get("resources") or {}).get("eventBytes", 4096)),
            },
            "description": str(manifest_src.get("description") or ""),
        }
        manifest_bytes = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        integrity_bytes = (
            json.dumps(
                {
                    "algorithm": "sha256",
                    "files": {
                        "manifest.json": hashlib.sha256(manifest_bytes).hexdigest(),
                        entry_name: hashlib.sha256(cclp_bytes).hexdigest(),
                    },
                },
                indent=2,
            )
            + "\n"
        ).encode("utf-8")

        slug = _project_slug(proj)
        work_out_dir = BUILD_ROOT / "live" / slug
        work_out_dir.mkdir(parents=True, exist_ok=True)
        ccapp_dest = (output_path or (work_out_dir / f"{proj.name}.ccapp")).resolve()
        ccapp_dest.parent.mkdir(parents=True, exist_ok=True)
        tmp_ccapp = ccapp_dest.with_suffix(".ccapp.tmp")

        with zipfile.ZipFile(tmp_ccapp, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            zf.writestr(entry_name, cclp_bytes)
            zf.writestr("integrity.json", integrity_bytes)
            zf.writestr("manifest.json", manifest_bytes)
        tmp_ccapp.replace(ccapp_dest)

        # Also persist a copy under <project_dir>/build/<name>.ccapp so the user always has it at hand.
        persisted_path = ccapp_dest
        if output_path is None:
            proj_build_ccapp = proj / "build" / f"{proj.name}.ccapp"
            proj_build_ccapp.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ccapp_dest, proj_build_ccapp)
            persisted_path = proj_build_ccapp.resolve()

        ccapp_bytes = ccapp_dest.read_bytes()
        total_ms = int((time.monotonic() - t0) * 1000)
        return {
            "ok": True,
            "runtime": "lua",
            "packageFormat": "ccapp",
            "projectDir": str(proj),
            "appId": app_id,
            "title": title,
            "version": version,
            "surface": surface,
            "ccappPath": str(persisted_path),
            "mpxsimPath": str(ccapp_dest),
            "mpxsimBytes": len(ccapp_bytes),
            "mpxsimSha256": hashlib.sha256(ccapp_bytes).hexdigest(),
            "stdout": f"Packed zero-compile Lua .ccapp ({len(lua_modules)} modules, {len(ccapp_bytes)} bytes)",
            "stderr": "",
            "buildMs": total_ms,
        }
    except Exception as exc:
        return {
            "ok": False,
            "runtime": "lua",
            "projectDir": str(proj),
            "error": str(exc),
            "buildMs": int((time.monotonic() - t0) * 1000),
        }


def init_guest_project(
    directory: Path,
    *,
    app_id: str | None = None,
    title: str | None = None,
    version: str = "0.1.0",
    mp_root: Path | None = None,
) -> dict[str, Any]:
    """Scaffold a canonical MicroPixel C++23 Guest project using upstream `tools/micropixel init`."""
    resolved_mp = resolve_micropixel_root(mp_root)
    cli_path = find_micropixel_cli(resolved_mp)
    target_dir = directory.expanduser().resolve()
    cmd = [
        sys.executable,
        str(cli_path),
        "--json",
        "init",
        str(target_dir),
        "--version",
        version,
    ]
    if app_id:
        cmd.extend(["--app-id", app_id])
    if title:
        cmd.extend(["--title", title])
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip() or f"exit code {proc.returncode}"
        return {"ok": False, "error": detail, "directory": str(target_dir)}
    parsed: dict[str, Any] = {}
    try:
        parsed = json.loads(proc.stdout.strip())
    except ValueError:
        parsed = {"raw": proc.stdout.strip()}
    return {
        "ok": True,
        "directory": str(target_dir),
        "manifestPath": str(target_dir / "app.json"),
        "mainSourcePath": str(target_dir / "src" / "main.cpp"),
        "initResult": parsed,
    }


def _ensure_wasi_clangxx_shim(wasi_cxx: Path) -> Path:
    """Wrap WASI-SDK clang++ to disable +call-indirect-overlong when supported.

    WASI-SDK 33 (LLVM 22) enables +call-indirect-overlong by default even with
    -mno-reference-types, causing browser wamrc-riscv32 --disable-ref-types to
    fail with 'Error: ref-types instruction was found'. Passing
    -mno-call-indirect-overlong fixes this even when invoking an older cached
    upstream tools/micropixel CLI.
    """
    probe = subprocess.run(
        [str(wasi_cxx), "--target=wasm32-wasip1", "-mno-call-indirect-overlong", "-x", "c++", "-fsyntax-only", "-"],
        input="",
        text=True,
        capture_output=True,
        check=False,
    )
    if probe.returncode != 0:
        return wasi_cxx

    shim_dir = BUILD_ROOT / "live"
    shim_dir.mkdir(parents=True, exist_ok=True)
    shim = shim_dir / "wasi-clangxx-aot-safe.sh"
    real_quoted = str(wasi_cxx).replace("'", "'\"'\"'")
    script = (
        "#!/bin/sh\n"
        f"REAL='{real_quoted}'\n"
        'for arg in "$@"; do\n'
        '  if [ "$arg" = "-c" ]; then\n'
        '    exec "$REAL" -mno-call-indirect-overlong "$@"\n'
        "  fi\n"
        "done\n"
        'exec "$REAL" "$@"\n'
    )
    if not shim.is_file() or shim.read_text(encoding="utf-8") != script:
        shim.write_text(script, encoding="utf-8")
        shim.chmod(0o755)
    return shim


def _ensure_noop_wamrc_shim() -> Path:
    """Create a tiny fast wamrc 2.4.3 shim so `tools/micropixel build` produces canonical .wasm
    (including i18n/sfx/asset generators and incremental .o caching) without requiring native wamrc."""
    shim_dir = BUILD_ROOT / "live"
    shim_dir.mkdir(parents=True, exist_ok=True)
    shim = shim_dir / "noop-wamrc.sh"
    script = (
        "#!/bin/sh\n"
        'if [ "$1" = "--version" ]; then echo "wamrc 2.4.3"; exit 0; fi\n'
        'out=""\n'
        "while [ $# -gt 0 ]; do\n"
        '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi\n'
        "done\n"
        'if [ -n "$out" ]; then printf "\\000aot\\006\\000\\000\\000" > "$out"; fi\n'
    )
    if not shim.is_file() or shim.read_text(encoding="utf-8") != script:
        shim.write_text(script, encoding="utf-8")
        shim.chmod(0o755)
    return shim


def build_project_to_mpxsim(
    project_dir: Path,
    *,
    mp_root: Path | None = None,
    force: bool = False,
    output_path: Path | None = None,
) -> dict[str, Any]:
    """Build or pack a MicroPixel project: zero-compile Lua `.ccapp` fast path, or C++23 `.mpxsim`."""
    t0 = time.monotonic()
    proj = project_dir.expanduser().resolve()
    if is_lua_project(proj):
        return pack_lua_project_to_ccapp(proj, output_path=output_path)
    if not (proj / "app.json").is_file():
        return {
            "ok": False,
            "projectDir": str(proj),
            "error": f"Not a MicroPixel project (missing {proj / 'app.json'} or {proj / 'lua' / 'main.lua'})",
            "buildMs": 0,
        }

    try:
        resolved_mp = resolve_micropixel_root(mp_root)
        core_dir = str(WEB_SIM_ROOT / "core")
        if core_dir not in sys.path:
            sys.path.insert(0, core_dir)
        import build_builtin_apps  # type: ignore[import-not-found]
        import build_core  # type: ignore[import-not-found]

        wasi_cxx = build_core.find_wasi_compiler("clang++")
        wrapped_wasi_cxx = _ensure_wasi_clangxx_shim(wasi_cxx)
        noop_wamrc = _ensure_noop_wamrc_shim()
    except Exception as exc:
        return {
            "ok": False,
            "projectDir": str(proj),
            "error": str(exc),
            "buildMs": int((time.monotonic() - t0) * 1000),
        }

    slug = _project_slug(proj)
    work_out_dir = BUILD_ROOT / "live" / slug
    work_out_dir.mkdir(parents=True, exist_ok=True)
    mpxsim_dest = (output_path or (work_out_dir / f"{proj.name}.mpxsim")).resolve()
    tmp_mpxsim = mpxsim_dest.with_suffix(".mpxsim.tmp")

    env = {
        **os.environ,
        "WASI_CLANGXX": str(wrapped_wasi_cxx),
        "WASI_SDK_PATH": str(wasi_cxx.parent.parent),
        "WAMRC": str(noop_wamrc),
    }
    cmd = [
        sys.executable,
        str(find_micropixel_cli(resolved_mp)),
        "build",
        str(proj),
        "--aot-target",
        "riscv32-ilp32f",
        "--output-dir",
        str(work_out_dir),
    ]
    if force:
        cmd.append("--force")

    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, check=False)
    build_ms = int((time.monotonic() - t0) * 1000)
    if proc.returncode != 0:
        err_text = (proc.stderr or proc.stdout or "").strip() or f"build failed (exit code {proc.returncode})"
        return {
            "ok": False,
            "projectDir": str(proj),
            "error": err_text,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
            "buildMs": build_ms,
        }

    wasm_path = work_out_dir / f"{proj.name}.wasm"
    if not wasm_path.is_file():
        candidates = sorted(work_out_dir.glob("*.wasm"), key=lambda p: p.stat().st_mtime_ns, reverse=True)
        if not candidates:
            return {
                "ok": False,
                "projectDir": str(proj),
                "error": f"Build succeeded but no .wasm produced in {work_out_dir}",
                "stdout": proc.stdout,
                "stderr": proc.stderr,
                "buildMs": build_ms,
            }
        wasm_path = candidates[0]

    try:
        info = build_builtin_apps.package_mpxsim(proj, wasm_path, tmp_mpxsim)
        tmp_mpxsim.replace(mpxsim_dest)
    except Exception as exc:
        if tmp_mpxsim.exists():
            tmp_mpxsim.unlink(missing_ok=True)
        return {
            "ok": False,
            "projectDir": str(proj),
            "error": f"Failed to package .mpxsim: {exc}",
            "stdout": proc.stdout,
            "stderr": proc.stderr,
            "buildMs": int((time.monotonic() - t0) * 1000),
        }

    total_ms = int((time.monotonic() - t0) * 1000)
    mpxsim_bytes = mpxsim_dest.read_bytes()
    return {
        "ok": True,
        "projectDir": str(proj),
        "appId": info.get("appId", f"local.{proj.name}"),
        "title": info.get("title", proj.name),
        "version": info.get("version", "0.1.0"),
        "mpxsimPath": str(mpxsim_dest),
        "mpxsimBytes": len(mpxsim_bytes),
        "mpxsimSha256": hashlib.sha256(mpxsim_bytes).hexdigest(),
        "stdout": proc.stdout,
        "stderr": proc.stderr,
        "buildMs": total_ms,
    }


def _file_sha256(path: Path | None) -> str | None:
    if path is None or not path.is_file():
        return None
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _detect_default_cjk_font_pack(project_dir: Path, title: str | None = None) -> Path | None:
    """Return a bundled CJK language pack if the project contains CJK UI text."""
    samples: list[str] = []
    if title:
        samples.append(title)
    for rel in ("app.json", "manifest.json", "lua/main.lua", "main.lua", "src/main.cpp"):
        cand = project_dir / rel
        if cand.is_file():
            try:
                samples.append(cand.read_bytes()[:65536].decode("utf-8", errors="ignore"))
            except OSError:
                pass
    joined = "\n".join(samples)
    if not any("\u4e00" <= ch <= "\u9fff" for ch in joined):
        return None
    zh_pack = ARTIFACTS_ROOT / "fonts" / "micropixel.fonts.noto.zh-cn.bundle.bin"
    return zh_pack.resolve() if zh_pack.is_file() else None


class SimBridgeState:
    """Thread-safe shared state between the browser simulator tab, file watcher, and CLI/MCP."""

    def __init__(
        self,
        board: str = "reterminal-d1001",
        project_dir: Path | None = None,
        local_mpxsim: Path | None = None,
        font_pack: Path | None = None,
        mp_root: Path | None = None,
    ) -> None:
        self.lock = threading.Lock()
        self.build_lock = threading.Lock()
        self.server_id = f"{os.getpid()}-{int(time.time() * 1000)}"
        self.board = board
        self.project_dir = project_dir.expanduser().resolve() if project_dir else None
        self.local_mpxsim = local_mpxsim.expanduser().resolve() if local_mpxsim else None
        self.local_mpxsim_sha256 = _file_sha256(self.local_mpxsim)
        self.font_pack = font_pack.expanduser().resolve() if font_pack else None
        self.mp_root = mp_root.expanduser().resolve() if mp_root else None
        self.reload_token = 1
        self.last_browser_seen_at = 0.0
        self.build_state: dict[str, Any] = {
            "status": "idle",
            "projectDir": str(self.project_dir) if self.project_dir else None,
            "appId": None,
            "title": None,
            "version": None,
            "buildMs": 0,
            "error": None,
            "updatedAt": 0.0,
            "reloadToken": self.reload_token,
        }
        self.last_snapshot: dict[str, Any] = {
            "protocolVersion": 1,
            "sessionId": 0,
            "boardId": board,
            "activeAppId": "",
            "lifecycle": "idle",
            "generation": 0,
            "uptimeMs": 0,
            "lastAppDiagnostic": None,
            "transport": "sim",
        }
        self.logs: list[dict[str, Any]] = []
        self.last_screenshot_png: bytes | None = None
        self.last_screenshot_meta: dict[str, Any] = {"width": 0, "height": 0, "sha256": ""}
        self._pending_commands: queue.Queue[dict[str, Any]] = queue.Queue()
        self._cmd_waiters: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self._next_cmd_id = 1

    def mark_browser_seen(self) -> None:
        with self.lock:
            self.last_browser_seen_at = time.time()

    def is_browser_connected(self, max_age_s: float = 3.0) -> bool:
        with self.lock:
            return self.last_browser_seen_at > 0 and (time.time() - self.last_browser_seen_at) <= max_age_s

    def enqueue_browser_command(self, cmd_type: str, payload: dict[str, Any], timeout: float = 10.0) -> dict[str, Any]:
        with self.lock:
            cmd_id = f"cmd-{self._next_cmd_id}"
            self._next_cmd_id += 1
            evt = threading.Event()
            box: dict[str, Any] = {}
            self._cmd_waiters[cmd_id] = (evt, box)
        self._pending_commands.put({"id": cmd_id, "type": cmd_type, "payload": payload})
        if not evt.wait(timeout=timeout):
            with self.lock:
                self._cmd_waiters.pop(cmd_id, None)
            return {"ok": False, "error": "Simulator browser tab did not respond in time"}
        return box.get("result", {"ok": True})

    def drain_commands(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        while True:
            try:
                out.append(self._pending_commands.get_nowait())
            except queue.Empty:
                break
        return out

    def resolve_command(self, cmd_id: str, result: dict[str, Any]) -> None:
        with self.lock:
            entry = self._cmd_waiters.pop(cmd_id, None)
        if entry is not None:
            evt, box = entry
            box["result"] = result
            evt.set()

    def update_telemetry(self, body: dict[str, Any]) -> None:
        now = time.time()
        with self.lock:
            self.last_browser_seen_at = now
            if isinstance(body.get("snapshot"), dict):
                self.last_snapshot = {**body["snapshot"], "transport": "sim"}
                if isinstance(body["snapshot"].get("boardId"), str) and body["snapshot"]["boardId"]:
                    self.board = body["snapshot"]["boardId"]
            if isinstance(body.get("logs"), list):
                self.logs.extend(body["logs"])
                if len(self.logs) > 2000:
                    self.logs = self.logs[-2000:]
            if isinstance(body.get("screenshotPngBase64"), str):
                raw = base64.b64decode(body["screenshotPngBase64"])
                self.last_screenshot_png = raw
                self.last_screenshot_meta = {
                    "width": int(body.get("width", 0)),
                    "height": int(body.get("height", 0)),
                    "sha256": hashlib.sha256(raw).hexdigest(),
                }

    def query_logs(self, after_sequence: int = 0, source: str = "all", limit: int = 200) -> dict[str, Any]:
        with self.lock:
            filtered = [
                entry
                for entry in self.logs
                if int(entry.get("sequence", 0)) > after_sequence
                and (source == "all" or entry.get("source") == source)
            ]
            has_more = len(filtered) > limit
            sliced = filtered[:limit]
            next_cursor = int(sliced[-1]["sequence"]) if sliced else after_sequence
            return {
                "transport": "sim",
                "entries": sliced,
                "cursor": next_cursor,
                "hasMore": has_more,
                "truncated": False,
            }

    def trigger_reload(self) -> int:
        with self.lock:
            self.local_mpxsim_sha256 = _file_sha256(self.local_mpxsim)
            self.reload_token += 1
            token = self.reload_token
            self.build_state["reloadToken"] = token
        self._pending_commands.put({"id": f"reload-{token}", "type": "reload", "payload": {"token": token}})
        return token

    def build_and_publish_project(
        self,
        project_dir: Path | None = None,
        *,
        force: bool = False,
        board: str | None = None,
    ) -> dict[str, Any]:
        """Thread-safe build of a MicroPixel project; updates local_mpxsim and triggers browser hot-reload."""
        with self.build_lock:
            with self.lock:
                target_proj = (project_dir.expanduser().resolve() if project_dir else self.project_dir)
                if target_proj is None:
                    return {"ok": False, "error": "No project directory specified"}
                prev_board = self.board
                self.project_dir = target_proj
                if board:
                    self.board = board
                self.build_state = {
                    **self.build_state,
                    "status": "building",
                    "projectDir": str(target_proj),
                    "error": None,
                    "updatedAt": time.time(),
                }

            res = build_project_to_mpxsim(target_proj, mp_root=self.mp_root, force=force)
            now = time.time()
            if not res.get("ok"):
                with self.lock:
                    self.build_state = {
                        **self.build_state,
                        "status": "error",
                        "projectDir": str(target_proj),
                        "buildMs": res.get("buildMs", 0),
                        "error": res.get("error", "Build failed"),
                        "updatedAt": now,
                    }
                return {**res, "browserConnected": self.is_browser_connected()}

            mpxsim_path = Path(res["mpxsimPath"])
            new_sha = res.get("mpxsimSha256") or _file_sha256(mpxsim_path)
            auto_font_pack = _detect_default_cjk_font_pack(target_proj, res.get("title"))
            with self.lock:
                prev_sha = self.local_mpxsim_sha256
                prev_had_app = self.local_mpxsim is not None
                self.local_mpxsim = mpxsim_path
                self.local_mpxsim_sha256 = new_sha
                if self.font_pack is None and auto_font_pack is not None:
                    self.font_pack = auto_font_pack
                artifact_changed = force or (not prev_had_app) or (new_sha != prev_sha)
                if artifact_changed:
                    self.reload_token += 1
                token = self.reload_token
                self.build_state = {
                    "status": "ok",
                    "projectDir": str(target_proj),
                    "appId": res.get("appId"),
                    "title": res.get("title"),
                    "version": res.get("version"),
                    "buildMs": res.get("buildMs", 0),
                    "error": None,
                    "updatedAt": now,
                    "reloadToken": token,
                }
                browser_connected = self.last_browser_seen_at > 0 and (now - self.last_browser_seen_at) <= 3.0

            # Only push an explicit set_board command when the target board actually changed.
            # Sending a redundant set_board on every rebuild tears down the DOM and restarts the Guest Worker
            # right after hot-reload already launched it.
            if board and board != prev_board and browser_connected:
                self.enqueue_browser_command("set_board", {"board": board}, timeout=5.0)

            return {
                **res,
                "reloadToken": token,
                "browserConnected": browser_connected,
            }


class ProjectWatcher:
    """Zero-dependency polling watcher that triggers incremental `.mpxsim` rebuilds on save."""

    def __init__(self, state: SimBridgeState, poll_interval_s: float = 0.35, debounce_s: float = 0.25) -> None:
        self.state = state
        self.poll_interval_s = poll_interval_s
        self.debounce_s = debounce_s
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run, name="micropixel-project-watcher", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)

    def _run(self) -> None:
        watched_dir: Path | None = None
        last_snap: dict[str, tuple[int, int]] = {}
        pending_change_at: float | None = None

        while not self._stop_event.is_set():
            with self.state.lock:
                cur_dir = self.state.project_dir

            if cur_dir is None or not cur_dir.is_dir():
                watched_dir = None
                last_snap = {}
                pending_change_at = None
                self._stop_event.wait(self.poll_interval_s)
                continue

            if cur_dir != watched_dir:
                watched_dir = cur_dir
                last_snap = snapshot_project_files(cur_dir)
                pending_change_at = None
                self._stop_event.wait(self.poll_interval_s)
                continue

            cur_snap = snapshot_project_files(cur_dir)
            if cur_snap != last_snap:
                last_snap = cur_snap
                pending_change_at = time.monotonic()
            elif pending_change_at is not None and (time.monotonic() - pending_change_at) >= self.debounce_s:
                pending_change_at = None
                print(f"[watch] Detected change in {cur_dir.name}, rebuilding...", flush=True)
                res = self.state.build_and_publish_project(cur_dir)
                if res.get("ok"):
                    print(
                        f"[watch] Built {res.get('appId')} in {res.get('buildMs')}ms "
                        f"(reloadToken={res.get('reloadToken')})",
                        flush=True,
                    )
                else:
                    print(f"[watch] Build failed ({res.get('buildMs')}ms):\n{res.get('error')}", flush=True)

            self._stop_event.wait(self.poll_interval_s)


def make_handler_class(state: SimBridgeState, static_root: Path):
    class SimRequestHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

        def _send_coop_headers(self) -> None:
            _add_isolation_headers(self)

        def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
            payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status)
                _add_isolation_headers(self)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _send_bytes(self, data: bytes, content_type: str, status: int = HTTPStatus.OK) -> None:
            try:
                self.send_response(status)
                _add_isolation_headers(self)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            route = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if route == "/api/sim/health":
                now = time.time()
                with state.lock:
                    seen_ago_ms = (
                        int((now - state.last_browser_seen_at) * 1000) if state.last_browser_seen_at > 0 else None
                    )
                    self._send_json(
                        {
                            "ok": True,
                            "pid": os.getpid(),
                            "serverId": state.server_id,
                            "board": state.board,
                            "projectDir": str(state.project_dir) if state.project_dir else None,
                            "hasLocalApp": state.local_mpxsim is not None and state.local_mpxsim.is_file(),
                            "localAppSha256": state.local_mpxsim_sha256,
                            "browserConnected": seen_ago_ms is not None and seen_ago_ms <= 3000,
                            "lastBrowserSeenAgoMs": seen_ago_ms,
                            "reloadToken": state.reload_token,
                            "buildState": dict(state.build_state),
                            "activeAppId": state.last_snapshot.get("activeAppId", ""),
                            "lifecycle": state.last_snapshot.get("lifecycle", "idle"),
                        }
                    )
                return

            if route == "/api/sim/build-status":
                with state.lock:
                    self._send_json(dict(state.build_state))
                return

            if route == "/api/sim/session.json":
                with state.lock:
                    has_local = state.local_mpxsim is not None and state.local_mpxsim.is_file()
                    is_ccapp = bool(has_local and state.local_mpxsim and state.local_mpxsim.suffix.lower() == ".ccapp")
                    local_url = ("/api/sim/local-app.ccapp" if is_ccapp else "/api/sim/local-app.mpxsim") if has_local else None
                    has_font = state.font_pack is not None and state.font_pack.is_file()
                    self._send_json(
                        {
                            "serverId": state.server_id,
                            "board": state.board,
                            "projectDir": str(state.project_dir) if state.project_dir else None,
                            "hasLocalApp": has_local,
                            "localAppUrl": local_url,
                            "localAppFileName": state.local_mpxsim.name if has_local and state.local_mpxsim else None,
                            "localAppFormat": ("ccapp" if is_ccapp else "mpxsim") if has_local else None,
                            "localAppSha256": state.local_mpxsim_sha256 if has_local else None,
                            "hasFontPack": has_font,
                            "fontPackUrl": "/api/sim/font-pack" if has_font else None,
                            "reloadToken": state.reload_token,
                            "buildState": dict(state.build_state),
                        }
                    )
                return

            if route in ("/api/sim/local-app.mpxsim", "/api/sim/local-app.ccapp"):
                with state.lock:
                    local_path = state.local_mpxsim
                if not local_path or not local_path.is_file():
                    self._send_json({"error": "No local app loaded"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_bytes(local_path.read_bytes(), "application/zip")
                return

            if route == "/api/sim/font-pack":
                if not state.font_pack or not state.font_pack.is_file():
                    self._send_json({"error": "No font pack configured"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_bytes(state.font_pack.read_bytes(), "application/octet-stream")
                return

            if route == "/api/sim/status":
                with state.lock:
                    self._send_json(state.last_snapshot)
                return

            if route == "/api/sim/last-error":
                with state.lock:
                    self._send_json(
                        {
                            "transport": "sim",
                            "error": state.last_snapshot.get("lastAppDiagnostic"),
                        }
                    )
                return

            if route == "/api/sim/logs":
                after_seq = int(qs.get("after", ["0"])[0] or "0")
                source = qs.get("source", ["all"])[0]
                limit = int(qs.get("limit", ["200"])[0] or "200")
                self._send_json(state.query_logs(after_seq, source, limit))
                return

            if route == "/api/sim/bridge/poll":
                state.mark_browser_seen()
                with state.lock:
                    has_local = state.local_mpxsim is not None and state.local_mpxsim.is_file()
                    is_ccapp = bool(has_local and state.local_mpxsim and state.local_mpxsim.suffix.lower() == ".ccapp")
                    local_url = ("/api/sim/local-app.ccapp" if is_ccapp else "/api/sim/local-app.mpxsim") if has_local else None
                    has_font = state.font_pack is not None and state.font_pack.is_file()
                    payload = {
                        "serverId": state.server_id,
                        "commands": state.drain_commands(),
                        "reloadToken": state.reload_token,
                        "hasLocalApp": has_local,
                        "localAppUrl": local_url,
                        "localAppFileName": state.local_mpxsim.name if has_local and state.local_mpxsim else None,
                        "localAppFormat": ("ccapp" if is_ccapp else "mpxsim") if has_local else None,
                        "localAppSha256": state.local_mpxsim_sha256 if has_local else None,
                        "hasFontPack": has_font,
                        "fontPackUrl": "/api/sim/font-pack" if has_font else None,
                        "buildState": dict(state.build_state),
                        "board": state.board,
                    }
                self._send_json(payload)
                return

            if route == "/api/sim/packager-health":
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                import bundle_packager  # type: ignore[import-not-found]

                self._send_json(bundle_packager.probe_packager_capabilities())
                return

            if route == "/api/sim/screenshot":
                with state.lock:
                    cached = state.last_screenshot_png
                if cached is not None:
                    self._send_bytes(cached, "image/png")
                    return
                self._send_json({"error": "No screenshot captured yet"}, HTTPStatus.SERVICE_UNAVAILABLE)
                return

            # Static file serving from apps/web/dist
            rel = route.lstrip("/") or "index.html"
            candidate = (static_root / rel).resolve()
            if not candidate.is_relative_to(static_root.resolve()) or not candidate.is_file():
                # Fallback to repo artifacts/ if requested directly
                if rel.startswith("artifacts/"):
                    alt = (ARTIFACTS_ROOT / rel[len("artifacts/") :]).resolve()
                    if alt.is_relative_to(ARTIFACTS_ROOT.resolve()) and alt.is_file():
                        candidate = alt
                    else:
                        self._send_json({"error": f"Not found: {route}"}, HTTPStatus.NOT_FOUND)
                        return
                else:
                    self._send_json({"error": f"Not found: {route}"}, HTTPStatus.NOT_FOUND)
                    return

            ctype, _ = mimetypes.guess_type(str(candidate))
            if candidate.suffix == ".wasm":
                ctype = "application/wasm"
            elif candidate.suffix in (".js", ".mjs"):
                ctype = "application/javascript; charset=utf-8"
            elif candidate.suffix == ".css":
                ctype = "text/css; charset=utf-8"
            elif candidate.suffix == ".svg":
                ctype = "image/svg+xml"
            elif not ctype:
                ctype = "application/octet-stream"
            self._send_bytes(candidate.read_bytes(), ctype)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            route = parsed.path

            if route == "/api/sim/package-bundle":
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                import bundle_packager  # type: ignore[import-not-found]

                qs = urllib.parse.parse_qs(parsed.query)
                target = (
                    qs.get("target", [""])[0]
                    or self.headers.get("X-MicroPixel-Target", "")
                    or "riscv32-ilp32f"
                ).strip()
                app_id = (qs.get("appId", [""])[0] or self.headers.get("X-MicroPixel-App-Id", "")).strip() or None
                title = (qs.get("title", [""])[0] or self.headers.get("X-MicroPixel-Title", "")).strip() or None
                version = (qs.get("version", [""])[0] or self.headers.get("X-MicroPixel-Version", "")).strip() or None

                length = int(self.headers.get("Content-Length", "0") or "0")
                if length <= 0 or length > bundle_packager.MAX_UPLOAD_BYTES:
                    self._send_json({"error": f"Invalid upload length: {length}"}, HTTPStatus.BAD_REQUEST)
                    return
                raw = self.rfile.read(length)
                try:
                    result = bundle_packager.package_input_to_bundle(
                        raw,
                        target=target,
                        app_id_override=app_id,
                        title_override=title,
                        version_override=version,
                    )
                except bundle_packager.PackagerError as exc:
                    self._send_json({"error": str(exc)}, exc.status)
                    return
                except Exception as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                    return

                self.send_response(int(HTTPStatus.OK))
                self._send_coop_headers()
                self.send_header("Content-Type", "application/vnd.micropixel.app")
                self.send_header("Content-Length", str(len(result.bundle_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-MicroPixel-App-Id", result.app_id)
                self.send_header("X-MicroPixel-Target", result.target)
                self.send_header("X-MicroPixel-Version", result.version)
                self.send_header("X-MicroPixel-Sha256", result.sha256)
                self.end_headers()
                self.wfile.write(result.bundle_bytes)
                return

            body = self._read_json()

            if route == "/api/sim/bridge/telemetry":
                state.update_telemetry(body)
                self._send_json({"ok": True})
                return

            if route == "/api/sim/bridge/respond":
                cmd_id = str(body.get("id", ""))
                state.resolve_command(cmd_id, body.get("result", {"ok": True}))
                self._send_json({"ok": True})
                return

            if route == "/api/sim/project/init":
                raw_dir = str(body.get("directory") or "").strip()
                if not raw_dir:
                    self._send_json({"ok": False, "error": "directory is required"}, HTTPStatus.BAD_REQUEST)
                    return
                runtime = str(body.get("runtime") or "lua").strip().lower()
                if runtime == "cpp":
                    res = init_guest_project(
                        Path(raw_dir),
                        app_id=body.get("appId") or None,
                        title=body.get("title") or None,
                        version=str(body.get("version") or "0.1.0"),
                        mp_root=state.mp_root,
                    )
                else:
                    res = init_lua_project(
                        Path(raw_dir),
                        app_id=body.get("appId") or None,
                        title=body.get("title") or None,
                        version=str(body.get("version") or "0.1.0"),
                        surface=str(body.get("surface") or "portrait"),
                    )
                status = HTTPStatus.OK if res.get("ok") else HTTPStatus.BAD_REQUEST
                self._send_json(res, status)
                return

            if route == "/api/sim/project/build":
                raw_dir = body.get("projectDir")
                proj_path = Path(str(raw_dir)) if raw_dir else None
                force = bool(body.get("force", False))
                board = str(body.get("board")).strip() if body.get("board") else None
                res = state.build_and_publish_project(proj_path, force=force, board=board)
                status = HTTPStatus.OK if res.get("ok") else HTTPStatus.UNPROCESSABLE_ENTITY
                self._send_json(res, status)
                return

            if route == "/api/sim/board":
                board_id = str(body.get("board") or "").strip()
                if not board_id:
                    self._send_json({"ok": False, "error": "board is required"}, HTTPStatus.BAD_REQUEST)
                    return
                with state.lock:
                    state.board = board_id
                if state.is_browser_connected():
                    res = state.enqueue_browser_command("set_board", {"board": board_id}, timeout=8.0)
                    self._send_json({"ok": bool(res.get("ok", True)), "board": board_id, "result": res})
                else:
                    self._send_json({"ok": True, "board": board_id, "browserConnected": False})
                return

            if route == "/api/sim/input":
                operations = body.get("operations", [])
                res = state.enqueue_browser_command("input", {"operations": operations}, timeout=15.0)
                self._send_json(
                    {"status": "succeeded" if res.get("ok", True) else "failed", "result": res, "transport": "sim"}
                )
                return

            if route == "/api/sim/screenshot":
                res = state.enqueue_browser_command("screenshot", {}, timeout=10.0)
                with state.lock:
                    png = state.last_screenshot_png
                    meta = dict(state.last_screenshot_meta)
                if png is not None and res.get("ok", False):
                    self._send_json(
                        {
                            "ok": True,
                            "width": meta["width"],
                            "height": meta["height"],
                            "sha256": meta["sha256"],
                            "pngBase64": base64.b64encode(png).decode("ascii"),
                        }
                    )
                else:
                    self._send_json(
                        {"ok": False, "error": res.get("error", "No screenshot available")},
                        HTTPStatus.SERVICE_UNAVAILABLE,
                    )
                return

            if route == "/api/sim/reload":
                token = state.trigger_reload()
                self._send_json({"ok": True, "reloadToken": token})
                return

            self._send_json({"error": f"Unknown route: {route}"}, HTTPStatus.NOT_FOUND)

    return SimRequestHandler


class SimServer:
    """Starts the local HTTP COOP/COEP simulator server, optional file watcher, and session discovery."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 4178,
        board: str = "reterminal-d1001",
        project_dir: Path | None = None,
        local_mpxsim: Path | None = None,
        font_pack: Path | None = None,
        static_root: Path | None = None,
        mp_root: Path | None = None,
        watch: bool = False,
    ) -> None:
        self.host = host
        self.port = port
        self.static_root = static_root or WEB_DIST_DIR
        self.state = SimBridgeState(
            board=board,
            project_dir=project_dir,
            local_mpxsim=local_mpxsim,
            font_pack=font_pack,
            mp_root=mp_root,
        )
        self.watcher = ProjectWatcher(self.state) if watch else None
        handler_cls = make_handler_class(self.state, self.static_root)
        self.httpd = ThreadingHTTPServer((host, port), handler_cls)
        self.actual_port = self.httpd.server_address[1]
        self.url = f"http://{self.host}:{self.actual_port}"

    def write_session_file(self) -> None:
        SESSION_FILE.parent.mkdir(parents=True, exist_ok=True)
        SESSION_FILE.write_text(
            json.dumps(
                {
                    "url": self.url,
                    "pid": os.getpid(),
                    "board": self.state.board,
                    "project": str(self.state.project_dir) if self.state.project_dir else None,
                    "startedAt": time.time(),
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    def clear_session_file(self) -> None:
        try:
            if SESSION_FILE.is_file():
                data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
                if data.get("pid") == os.getpid():
                    SESSION_FILE.unlink()
        except OSError:
            pass

    def serve_forever(self) -> None:
        self.write_session_file()
        if self.watcher is not None:
            self.watcher.start()
        try:
            self.httpd.serve_forever()
        finally:
            if self.watcher is not None:
                self.watcher.stop()
            self.clear_session_file()

    def shutdown(self) -> None:
        if self.watcher is not None:
            self.watcher.stop()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.clear_session_file()


class SimControlClient:
    """HTTP control client used by `tools/micropixel --transport sim` and local Vibe Coding agents."""

    def __init__(self, base_url: str | None = None, timeout: float = 30.0) -> None:
        self.base_url = (base_url or self.discover_url()).rstrip("/")
        self.timeout = timeout

    @staticmethod
    def discover_url() -> str:
        env_url = os.environ.get("MICROPIXEL_SIM_URL", "").strip()
        if env_url:
            return env_url
        if SESSION_FILE.is_file():
            try:
                data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
                if isinstance(data.get("url"), str) and data["url"]:
                    return data["url"]
            except (OSError, ValueError):
                pass
        return "http://127.0.0.1:4178"

    def _request_json(self, method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            try:
                return json.loads(exc.read().decode("utf-8"))
            except ValueError:
                raise RuntimeError(f"HTTP {exc.code} from {url}") from exc
        except urllib.error.URLError as exc:
            raise RuntimeError(
                f"Cannot reach MicroPixel Web Simulator at {self.base_url} (start it with `pnpm run serve`): {exc}"
            ) from exc

    def health(self) -> dict[str, Any]:
        return self._request_json("GET", "/api/sim/health")

    def device_status(self) -> dict[str, Any]:
        return self._request_json("GET", "/api/sim/status")

    def last_app_error(self) -> dict[str, Any]:
        return self._request_json("GET", "/api/sim/last-error")

    def read_logs(self, after_sequence: int = 0, source: str = "all", limit: int = 200) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"after": after_sequence, "source": source, "limit": limit})
        return self._request_json("GET", f"/api/sim/logs?{qs}")

    def build_project(self, project_dir: Path | None = None, force: bool = False, board: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"force": force}
        if project_dir is not None:
            payload["projectDir"] = str(project_dir.expanduser().resolve())
        if board is not None:
            payload["board"] = board
        return self._request_json("POST", "/api/sim/project/build", payload)

    def switch_board(self, board: str) -> dict[str, Any]:
        return self._request_json("POST", "/api/sim/board", {"board": board})

    def input_sequence(self, operations: list[dict[str, Any]]) -> dict[str, Any]:
        return self._request_json("POST", "/api/sim/input", {"operations": operations})

    def capture_screenshot(self) -> tuple[bytes, int, int]:
        res = self._request_json("POST", "/api/sim/screenshot", {})
        if not res.get("ok") or not res.get("pngBase64"):
            raise RuntimeError(res.get("error", "Screenshot capture failed"))
        return base64.b64decode(res["pngBase64"]), int(res.get("width", 0)), int(res.get("height", 0))


def run_headless_cli(app_or_project: Path, scenario: Path, out_dir: Path | None = None) -> int:
    """Build project to .mpxsim if needed, then execute Node headless scenario runner."""
    target = app_or_project.resolve()
    if target.is_dir() and (target / "app.json").is_file():
        res = build_project_to_mpxsim(target)
        if not res.get("ok"):
            print(res.get("error", "Build failed"), file=sys.stderr)
            return 1
        target = Path(res["mpxsimPath"])

    runner = WEB_SIM_ROOT / "packages" / "cli-headless" / "dist" / "run-scenario.js"
    if not runner.is_file():
        raise RuntimeError(f"Headless runner not built: {runner}. Run `pnpm run build` first.")
    cmd = ["node", str(runner), "--app", str(target), "--scenario", str(scenario.resolve())]
    if out_dir is not None:
        cmd.extend(["--out", str(out_dir.resolve())])
    return subprocess.run(cmd, check=False).returncode


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(
        description="Serve MicroPixel Web Simulator locally with COOP/COEP headers and live project hot-reload."
    )
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4178)
    parser.add_argument("--board", default="reterminal-d1001")
    parser.add_argument("--project", type=Path, default=None, help="MicroPixel Guest C++23 project directory (builds + hot-reloads)")
    parser.add_argument("--app", type=Path, default=None, help="Optional pre-built local .mpxsim or .wasm to auto-load")
    parser.add_argument("--font-pack", type=Path, default=None, help="Optional CJK .ttf/.cbin font pack")
    parser.add_argument("--micropixel-root", type=Path, default=None, help="Path to upstream micropixel repo")
    parser.add_argument("--watch", action="store_true", default=False, help="Watch --project (or later built projects) for auto-rebuild")
    parser.add_argument("--no-watch", action="store_true", default=False, help="Disable file watching even when --project is set")
    parser.add_argument("--open", action="store_true", default=False, help="Open the simulator URL in default browser")
    args = parser.parse_args(argv)

    project_dir = args.project.expanduser().resolve() if args.project else None
    enable_watch = (args.watch or project_dir is not None) and not args.no_watch

    server = SimServer(
        host=args.host,
        port=args.port,
        board=args.board,
        project_dir=project_dir,
        local_mpxsim=args.app.expanduser().resolve() if args.app else None,
        font_pack=args.font_pack.expanduser().resolve() if args.font_pack else None,
        mp_root=args.micropixel_root.expanduser().resolve() if args.micropixel_root else None,
        watch=enable_watch,
    )

    if project_dir is not None:
        def _initial_build() -> None:
            print(f"[vibe] Initial build for {project_dir}...", flush=True)
            res = server.state.build_and_publish_project(project_dir)
            if res.get("ok"):
                print(f"[vibe] Ready: {res.get('appId')} ({res.get('buildMs')}ms)", flush=True)
            else:
                print(f"[vibe] Initial build failed (watching for fixes):\n{res.get('error')}", flush=True)

        threading.Thread(target=_initial_build, name="micropixel-initial-build", daemon=True).start()

    watch_note = ", hot-reload watch ON" if enable_watch else ""
    print(f"MicroPixel Web Simulator serving at {server.url} (COOP/COEP enabled{watch_note}, Ctrl-C to stop)", flush=True)
    if args.open:
        webbrowser.open(f"{server.url}/?board={urllib.parse.quote(args.board)}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
