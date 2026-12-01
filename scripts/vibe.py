#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Zero-config self-bootstrapping CLI for MicroPixel Vibe Coding.

Allows any local AI coding agent (Claude Code, Cursor, Codex, Antigravity) or developer
to prepare the environment, scaffold apps, incrementally compile + hot-reload the live
Web Simulator, capture PNG screenshots for visual self-review, inject touch/key/IMU
interactions, and switch target boards—all in the very first session with no manual
MCP setup or local `wamrc` installation.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
SERVER_DIR = REPO_ROOT / "server"
CORE_DIR = REPO_ROOT / "core"
for _p in (str(SERVER_DIR), str(CORE_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import build_core  # type: ignore[import-not-found]
import sim_bridge  # type: ignore[import-not-found]
import vibe_mcp  # type: ignore[import-not-found]

MICROPIXEL_SDK_LATEST_URL = "https://micropixel.ai/docs/releases/sdk/latest.json"
WASI_SDK_VERSION = "33.0"
WASI_SDK_TAG = "wasi-sdk-33"
CACHE_BASE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel"


def _download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(url, headers={"User-Agent": "micropixel-web-sim-vibe/0.1"})
    with urllib.request.urlopen(req, timeout=180) as resp, dest.open("wb") as out:
        shutil.copyfileobj(resp, out)


def _extract_single_root_tar(tar_path: Path, dest_dir: Path) -> None:
    tmp_extract = dest_dir.parent / f".{dest_dir.name}.extract-{os.getpid()}"
    if tmp_extract.exists():
        shutil.rmtree(tmp_extract)
    tmp_extract.mkdir(parents=True, exist_ok=True)
    try:
        with tarfile.open(tar_path, "r:*") as tf:
            tf.extractall(tmp_extract, filter="data") if sys.version_info >= (3, 12) else tf.extractall(tmp_extract)
        entries = [p for p in tmp_extract.iterdir() if not p.name.startswith(".")]
        src_root = entries[0] if len(entries) == 1 and entries[0].is_dir() else tmp_extract
        if dest_dir.exists():
            shutil.rmtree(dest_dir)
        shutil.move(str(src_root), str(dest_dir))
    finally:
        if tmp_extract.exists():
            shutil.rmtree(tmp_extract, ignore_errors=True)


def ensure_micropixel_sdk(*, allow_download: bool = True) -> Path:
    try:
        return sim_bridge.resolve_micropixel_root()
    except RuntimeError:
        if not allow_download:
            raise

    print("[setup] Downloading official MicroPixel Guest SDK...", file=sys.stderr, flush=True)
    req = urllib.request.Request(MICROPIXEL_SDK_LATEST_URL, headers={"User-Agent": "micropixel-web-sim-vibe/0.1"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        meta = json.loads(resp.read().decode("utf-8"))
    archive_url = str(meta.get("archiveUrl") or "").strip()
    if not archive_url:
        raise RuntimeError(f"Invalid SDK latest.json from {MICROPIXEL_SDK_LATEST_URL}")
    if archive_url.startswith("/"):
        archive_url = urllib.parse.urljoin("https://micropixel.ai", archive_url)
    expected_sha256 = str(meta.get("sha256") or "").strip().lower()

    sdk_dest = CACHE_BASE / "sdk"
    with tempfile.TemporaryDirectory(prefix="mpx-sdk-dl-") as tmp:
        tar_path = Path(tmp) / "micropixel-sdk.tar.gz"
        _download_file(archive_url, tar_path)
        if expected_sha256:
            actual_sha256 = hashlib.sha256(tar_path.read_bytes()).hexdigest().lower()
            if actual_sha256 != expected_sha256:
                raise RuntimeError(f"MicroPixel SDK SHA-256 mismatch: expected {expected_sha256}, got {actual_sha256}")
        _extract_single_root_tar(tar_path, sdk_dest)

    cli = sim_bridge.find_micropixel_cli(sdk_dest)
    cli.chmod(cli.stat().st_mode | 0o111)
    return sdk_dest.resolve()


def _wasi_sdk_platform_slug() -> str:
    sys_name = platform.system().lower()
    mach = platform.machine().lower()
    if mach in ("x86_64", "amd64"):
        arch = "x86_64"
    elif mach in ("aarch64", "arm64"):
        arch = "arm64"
    else:
        raise RuntimeError(f"Unsupported CPU architecture for auto WASI-SDK download: {mach}")

    if sys_name == "linux":
        os_slug = "linux"
    elif sys_name == "darwin":
        os_slug = "macos"
    else:
        raise RuntimeError(
            f"Auto WASI-SDK download supports Linux/macOS (or WSL). On {sys_name}, install WASI-SDK {WASI_SDK_VERSION} and set WASI_SDK_PATH."
        )
    return f"{arch}-{os_slug}"


def ensure_wasi_sdk(*, allow_download: bool = True) -> Path:
    try:
        return build_core.find_wasi_compiler("clang++").parent.parent
    except RuntimeError:
        if not allow_download:
            raise

    slug = _wasi_sdk_platform_slug()
    url = f"https://github.com/WebAssembly/wasi-sdk/releases/download/{WASI_SDK_TAG}/wasi-sdk-{WASI_SDK_VERSION}-{slug}.tar.gz"
    print(f"[setup] Downloading WASI-SDK {WASI_SDK_VERSION} ({slug})...", file=sys.stderr, flush=True)
    wasi_dest = CACHE_BASE / f"wasi-sdk-{WASI_SDK_VERSION}"
    with tempfile.TemporaryDirectory(prefix="mpx-wasi-dl-") as tmp:
        tar_path = Path(tmp) / f"wasi-sdk-{WASI_SDK_VERSION}-{slug}.tar.gz"
        _download_file(url, tar_path)
        _extract_single_root_tar(tar_path, wasi_dest)

    if not (wasi_dest / "bin" / "clang++").is_file():
        raise RuntimeError(f"Extracted WASI-SDK missing bin/clang++ in {wasi_dest}")
    return wasi_dest.resolve()


def ensure_simulator_built() -> bool:
    dist_index = REPO_ROOT / "apps" / "web" / "dist" / "index.html"
    headless_runner = REPO_ROOT / "packages" / "cli-headless" / "dist" / "run-scenario.js"
    if dist_index.is_file() and headless_runner.is_file():
        return False

    pnpm = shutil.which("pnpm")
    if not pnpm:
        raise RuntimeError("pnpm is not installed. Install Node.js >= 22 and pnpm (`corepack enable && corepack prepare pnpm@10 --activate`).")
    print("[setup] Installing Node dependencies and building Web Simulator...", file=sys.stderr, flush=True)
    subprocess.run([pnpm, "install", "--frozen-lockfile"], cwd=str(REPO_ROOT), check=True)
    subprocess.run([pnpm, "run", "build"], cwd=str(REPO_ROOT), check=True)
    return True


def _save_first_image(result: dict[str, Any], out_path: Path | None) -> str | None:
    if out_path is None:
        return None
    for block in result.get("content") or []:
        if block.get("type") == "image" and block.get("data"):
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(base64.b64decode(block["data"]))
            return str(out_path.resolve())
    return None


def _emit_tool_result(result: dict[str, Any], out_path: Path | None = None) -> int:
    saved = _save_first_image(result, out_path)
    text_blocks = [b.get("text", "") for b in (result.get("content") or []) if b.get("type") == "text"]
    payload: Any = None
    if len(text_blocks) == 1:
        try:
            payload = json.loads(text_blocks[0])
        except ValueError:
            payload = text_blocks[0]
    elif text_blocks:
        parsed_list = []
        for tb in text_blocks:
            try:
                parsed_list.append(json.loads(tb))
            except ValueError:
                parsed_list.append(tb)
        payload = parsed_list
    if isinstance(payload, dict) and saved:
        payload["screenshotPath"] = saved
    elif isinstance(payload, list) and saved:
        payload = {"results": payload, "screenshotPath": saved}

    if isinstance(payload, str):
        print(payload)
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 1 if result.get("isError") else 0


def cmd_setup(args: argparse.Namespace) -> int:
    built_now = ensure_simulator_built()
    sdk_root = ensure_micropixel_sdk(allow_download=not args.skip_download)
    wasi_sdk = ensure_wasi_sdk(allow_download=not args.skip_download)
    discovered = sim_bridge.SimControlClient.discover_url()
    health = vibe_mcp._sim_health(discovered)
    print(
        json.dumps(
            {
                "ok": True,
                "sdkRoot": str(sdk_root),
                "wasiSdk": str(wasi_sdk),
                "simulatorBuiltNow": built_now,
                "simulatorRunning": bool(health and health.get("ok")),
                "simulatorUrl": discovered if (health and health.get("ok")) else None,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Zero-config MicroPixel Vibe Coding CLI for local AI agents.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_setup = sub.add_parser("setup", help="Verify/install MicroPixel Guest SDK, WASI-SDK, and Web Simulator build")
    p_setup.add_argument("--skip-download", action="store_true", help="Fail instead of downloading missing SDK/WASI-SDK")

    p_init = sub.add_parser("init", help="Scaffold a new MicroPixel C++23 Guest app")
    p_init.add_argument("directory", help="Target directory for the new app project")
    p_init.add_argument("--app-id", dest="app_id", default=None)
    p_init.add_argument("--title", default=None)
    p_init.add_argument("--version", default="0.1.0")

    p_prev = sub.add_parser("preview", help="Build incrementally, hot-reload browser simulator, and capture screenshot")
    p_prev.add_argument("project_dir", help="Path to MicroPixel project containing app.json")
    p_prev.add_argument("--board", default="reterminal-d1001")
    p_prev.add_argument("--out", type=Path, default=None, help="Output PNG screenshot path")
    p_prev.add_argument("--force", action="store_true")
    p_prev.add_argument("--open", dest="open_browser", action="store_true", default=True)
    p_prev.add_argument("--no-open", dest="open_browser", action="store_false")
    p_prev.add_argument("--no-screenshot", action="store_true")
    p_prev.add_argument("--wait-ms", type=int, default=450)

    p_shot = sub.add_parser("screenshot", help="Capture current simulator PNG screenshot")
    p_shot.add_argument("--out", type=Path, default=Path("build/screenshot.png"))
    p_shot.add_argument("--board", default=None)

    p_int = sub.add_parser("interact", help="Inject touch/swipe/key/imu/wait operations and capture screenshot")
    p_int.add_argument("--ops", required=True, help="JSON array of operations")
    p_int.add_argument("--out", type=Path, default=Path("build/after-interact.png"))
    p_int.add_argument("--settle-ms", type=int, default=180)
    p_int.add_argument("--no-screenshot", action="store_true")

    p_board = sub.add_parser("board", help="Switch active simulated hardware board and capture screenshot")
    p_board.add_argument("board_id", help="Board ID (e.g. reterminal-d1001, metalio-claw4, esp-mosaico, sensecap-watcher)")
    p_board.add_argument("--out", type=Path, default=None)
    p_board.add_argument("--no-screenshot", action="store_true")

    p_logs = sub.add_parser("logs", help="Read simulator logs and panic/watchdog diagnostics")
    p_logs.add_argument("--after", type=int, default=0)
    p_logs.add_argument("--source", choices=("all", "app", "host", "abi"), default="all")
    p_logs.add_argument("--limit", type=int, default=100)

    p_sdk = sub.add_parser("sdk", help="Print authoritative MicroPixel C++23 SDK reference")
    p_sdk.add_argument(
        "topic",
        nargs="?",
        default="overview",
        choices=("overview", "scene", "ui", "direct_surface", "input", "audio", "sensors", "storage", "boards", "examples"),
    )

    args = parser.parse_args(argv)

    if args.cmd == "setup":
        return cmd_setup(args)
    if args.cmd == "init":
        res = vibe_mcp.handle_tool_call(
            "micropixel_init_app",
            {"directory": args.directory, "appId": args.app_id, "title": args.title, "version": args.version},
        )
        return _emit_tool_result(res)
    if args.cmd == "preview":
        proj = Path(args.project_dir).expanduser().resolve()
        out_png = None if args.no_screenshot else (args.out or (proj / "build" / "preview.png"))
        res = vibe_mcp.handle_tool_call(
            "micropixel_build_and_preview",
            {
                "projectDir": str(proj),
                "board": args.board,
                "force": args.force,
                "openBrowser": args.open_browser,
                "captureScreenshot": not args.no_screenshot,
                "waitMs": args.wait_ms,
            },
        )
        return _emit_tool_result(res, out_png)
    if args.cmd == "screenshot":
        res = vibe_mcp.handle_tool_call("micropixel_screenshot", {"board": args.board})
        return _emit_tool_result(res, args.out)
    if args.cmd == "interact":
        ops = json.loads(args.ops)
        res = vibe_mcp.handle_tool_call(
            "micropixel_interact",
            {"operations": ops, "captureScreenshot": not args.no_screenshot, "settleMs": args.settle_ms},
        )
        return _emit_tool_result(res, None if args.no_screenshot else args.out)
    if args.cmd == "board":
        out_png = None if args.no_screenshot else (args.out or Path(f"build/board-{args.board_id}.png"))
        res = vibe_mcp.handle_tool_call(
            "micropixel_switch_board",
            {"board": args.board_id, "captureScreenshot": not args.no_screenshot},
        )
        return _emit_tool_result(res, out_png)
    if args.cmd == "logs":
        res = vibe_mcp.handle_tool_call(
            "micropixel_get_logs",
            {"afterSequence": args.after, "source": args.source, "limit": args.limit},
        )
        return _emit_tool_result(res)
    if args.cmd == "sdk":
        res = vibe_mcp.handle_tool_call("micropixel_sdk_reference", {"topic": args.topic})
        return _emit_tool_result(res)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
