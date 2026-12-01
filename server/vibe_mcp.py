#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Zero-dependency Stdio MCP Server for MicroPixel Vibe Coding.

Connects Claude Code, Cursor, Codex, and Antigravity directly to the local
MicroPixel Web Simulator (`sim_bridge.py`) and headless runner so AI agents can:
  1. Scaffold canonical MicroPixel C++23 Guest apps (`micropixel_init_app`)
  2. Incrementally compile to `.mpxsim` (no local `wamrc` needed) and hot-reload
     the live browser simulator (`micropixel_build_and_preview`)
  3. Inspect live PNG screenshots inline (`micropixel_screenshot`) with automatic
     headless fallback when no browser tab is open yet
  4. Inject touch taps, swipes, keys, and IMU tilt/shake (`micropixel_interact`)
  5. Switch between all 9 supported MicroPixel boards (`micropixel_switch_board`)
  6. Read Guest stdout/host logs and panic/watchdog diagnostics (`micropixel_get_logs`)
  7. Look up authoritative MicroPixel C++23 SDK APIs (`micropixel_sdk_reference`)

When satisfied with the live preview, the user clicks "Deploy" in the browser to
compile RISC-V AOT in-browser (`wamrc-riscv32.wasm`) and flash directly via Web Serial.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from typing import Any

SERVER_DIR = Path(__file__).resolve().parent
WEB_SIM_ROOT = SERVER_DIR.parent
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

import sim_bridge  # type: ignore[import-not-found]

PROTOCOL_VERSION = "2024-11-05"
SERVER_INFO = {"name": "micropixel-vibe-sim", "version": "0.1.0"}

BOARD_SUMMARY = [
    ("reterminal-d1001", "Seeed reTerminal D1001", "ESP32-P4 (RISC-V)", "800x1280 portrait", "inset=0", "touch, 6-axis IMU, audio, battery"),
    ("metalio-claw4", "Metalio-Claw4", "ESP32-P4 (RISC-V)", "720x720 square", "inset=0", "5-pt touch, accel+mag, haptics, battery, GPIO"),
    ("m5stack-tab5", "M5Stack Tab5", "ESP32-P4 (RISC-V)", "720x1280 portrait", "inset=0", "5-pt touch, 6-axis IMU, battery, 20 GPIO"),
    ("ksdiy-p4c5", "KSDIY ESP32-P4C5", "ESP32-P4 (RISC-V)", "480x800 portrait", "inset=0", "touch, 6-axis IMU, battery"),
    ("ksdiy-p4c5-landscape", "KSDIY ESP32-P4C5 Landscape", "ESP32-P4 (RISC-V)", "800x480 landscape", "inset=0", "touch, 6-axis IMU, battery"),
    ("esp-mosaico", "ESP-Mosaico", "ESP32-S31 (RISC-V)", "480x480 rounded", "inset=24px", "5-pt touch, 6-axis IMU+mag, haptics, battery, GPIO"),
    ("sensecap-watcher", "SenseCAP Watcher", "ESP32-S3 (Xtensa)", "412x412 circular", "inset=60px", "touch, rotary knob+press, battery"),
    ("esp-box-3", "ESP32-S3-BOX-3", "ESP32-S3 (Xtensa)", "320x240 landscape", "inset=0", "touch, 6-axis IMU, 12 GPIO"),
    ("szpi-esp32s3", "LCKFB SZPI", "ESP32-S3 (Xtensa)", "320x240 landscape", "inset=0", "touch, 6-axis IMU, 2 GPIO"),
    ("m5stack-cores3", "M5Stack CoreS3", "ESP32-S3 (Xtensa)", "320x240 landscape", "inset=0", "touch, 6-axis IMU, battery"),
]


def _sim_health(base_url: str, timeout: float = 1.5) -> dict[str, Any] | None:
    try:
        with urllib.request.urlopen(f"{base_url.rstrip('/')}/api/sim/health", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def _maybe_open_sim_browser(url: str, board: str, *, allow_open: bool) -> bool:
    if not allow_open or os.environ.get("MICROPIXEL_SIM_NO_OPEN", "") == "1":
        return False
    target = f"{url.rstrip('/')}/?board={urllib.parse.quote(board)}"
    try:
        return bool(webbrowser.open(target))
    except Exception:
        return False


def ensure_sim_server_running(
    *,
    project_dir: Path | None = None,
    board: str = "reterminal-d1001",
    open_browser: bool = False,
) -> tuple[str, dict[str, Any]]:
    """Ensure local `sim_bridge.py` is running; spawn detached with `--watch` if needed."""
    discovered = sim_bridge.SimControlClient.discover_url()
    health = _sim_health(discovered)
    if health and health.get("ok"):
        if open_browser and not health.get("browserConnected"):
            _maybe_open_sim_browser(discovered, board, allow_open=True)
        return discovered, health

    port = int(os.environ.get("MICROPIXEL_SIM_PORT", "4178"))
    host = os.environ.get("MICROPIXEL_SIM_HOST", "127.0.0.1")
    url = f"http://{host}:{port}"

    cmd = [
        sys.executable,
        str(SERVER_DIR / "sim_bridge.py"),
        "--host",
        host,
        "--port",
        str(port),
        "--board",
        board,
        "--watch",
    ]
    if open_browser and os.environ.get("MICROPIXEL_SIM_NO_OPEN", "") != "1":
        cmd.append("--open")

    log_dir = WEB_SIM_ROOT / "build"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = (log_dir / "sim-bridge-mcp.log").open("ab")
    subprocess.Popen(
        cmd,
        cwd=str(WEB_SIM_ROOT),
        stdin=subprocess.DEVNULL,
        stdout=log_file,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline:
        h = _sim_health(url, timeout=1.0)
        if h and h.get("ok"):
            return url, h
        time.sleep(0.15)
    raise RuntimeError(f"Timed out starting MicroPixel Web Simulator at {url} (see {log_dir / 'sim-bridge-mcp.log'})")


def capture_headless_screenshot(
    mpxsim_path: Path,
    *,
    board: str = "reterminal-d1001",
    wait_ms: int = 350,
    operations: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Fallback visual capture via `@micropixel/cli-headless` when no browser tab is open."""
    runner = WEB_SIM_ROOT / "packages" / "cli-headless" / "dist" / "run-scenario.js"
    if not runner.is_file():
        return {"ok": False, "error": f"Headless runner not built: {runner}. Run `pnpm run build` first."}

    ops: list[dict[str, Any]] = [{"type": "wait", "delayMs": 120}]
    for op in operations or []:
        kind = str(op.get("type", "")).lower()
        if kind == "wait":
            ops.append({"type": "wait", "delayMs": max(10, int(op.get("ms") or op.get("durationMs") or 100))})
        elif kind == "tap":
            x = int(op.get("x", 0))
            y = int(op.get("y", 0))
            hold = max(40, int(op.get("holdMs", 85)))
            ops.append({"type": "touch", "phase": "down", "x": x, "y": y, "delayMs": hold})
            ops.append({"type": "touch", "phase": "up", "x": x, "y": y, "delayMs": 40})
        elif kind == "swipe":
            x1, y1 = int(op.get("x1", 0)), int(op.get("y1", 0))
            x2, y2 = int(op.get("x2", 0)), int(op.get("y2", 0))
            dur = max(60, int(op.get("durationMs", 240)))
            n_steps = max(2, min(16, int(op.get("steps", 6))))
            step_ms = max(10, dur // n_steps)
            ops.append({"type": "touch", "phase": "down", "x": x1, "y": y1, "delayMs": step_ms})
            for i in range(1, n_steps + 1):
                r = i / n_steps
                ops.append({
                    "type": "touch",
                    "phase": "move",
                    "x": round(x1 + (x2 - x1) * r),
                    "y": round(y1 + (y2 - y1) * r),
                    "delayMs": step_ms,
                })
            ops.append({"type": "touch", "phase": "up", "x": x2, "y": y2, "delayMs": 40})
        elif kind == "touch":
            ops.append({
                "type": "touch",
                "phase": str(op.get("phase", "down")),
                "x": int(op.get("x", 0)),
                "y": int(op.get("y", 0)),
                "delayMs": max(20, int(op.get("delayMs", 40))),
            })
        elif kind == "key":
            code = str(op.get("code", "confirm")).lower()
            phase = str(op.get("phase", "press")).lower()
            if phase == "press":
                ops.append({"type": "key", "code": code, "phase": "down", "delayMs": max(40, int(op.get("holdMs", 85)))})
                ops.append({"type": "key", "code": code, "phase": "up", "delayMs": 40})
            else:
                ops.append({"type": "key", "code": code, "phase": phase, "delayMs": max(20, int(op.get("delayMs", 40)))})
        elif kind == "imu":
            ops.append({
                "type": "sensor",
                "kind": "accel",
                "values": [float(op.get("ax", 0.0)), float(op.get("ay", 0.0)), float(op.get("az", 9.81))],
                "delayMs": max(20, int(op.get("delayMs", 40))),
            })

    ops.append({"type": "wait", "delayMs": max(80, wait_ms)})
    ops.append({"type": "screenshot", "id": "frame", "delayMs": 20})

    with tempfile.TemporaryDirectory(prefix="mpx-mcp-headless-") as tmp:
        tmp_dir = Path(tmp)
        scen_path = tmp_dir / "scenario.json"
        out_dir = tmp_dir / "out"
        out_dir.mkdir()
        scen_path.write_text(
            json.dumps({"name": "mcp-preview", "board": board, "operations": ops}),
            encoding="utf-8",
        )
        proc = subprocess.run(
            ["node", str(runner), "--app", str(mpxsim_path), "--scenario", str(scen_path), "--out", str(out_dir)],
            capture_output=True,
            text=True,
            check=False,
        )
        png_path = out_dir / "frame.png"
        if not png_path.is_file():
            pngs = sorted(out_dir.glob("*.png"))
            png_path = pngs[-1] if pngs else png_path
        verdict_path = out_dir / "verdict.json"
        verdict = json.loads(verdict_path.read_text(encoding="utf-8")) if verdict_path.is_file() else {}
        if not png_path.is_file():
            return {
                "ok": False,
                "error": (proc.stderr or proc.stdout or "Headless runner did not emit frame.png").strip(),
                "verdict": verdict,
            }
        png_bytes = png_path.read_bytes()
        # Extract PNG dimensions from IHDR (bytes 16..24)
        w = int.from_bytes(png_bytes[16:20], "big") if len(png_bytes) >= 24 else 0
        h = int.from_bytes(png_bytes[20:24], "big") if len(png_bytes) >= 24 else 0
        return {
            "ok": True,
            "source": "headless",
            "width": w,
            "height": h,
            "sha256": hashlib.sha256(png_bytes).hexdigest(),
            "pngBytes": png_bytes,
            "verdict": verdict,
        }


def _read_sdk_reference(topic: str) -> str:
    topic_norm = (topic or "overview").strip().lower()
    if topic_norm == "boards":
        lines = [
            "# Supported MicroPixel Boards",
            "",
            "| Board ID | Device | Chip | Display | Safe Inset | Key Peripherals |",
            "|---|---|---|---|---|---|",
        ]
        for row in BOARD_SUMMARY:
            lines.append(f"| `{row[0]}` | {row[1]} | {row[2]} | {row[3]} | {row[4]} | {row[5]} |")
        lines.extend([
            "",
            "Always read `const auto info = app.graphics().info();` at runtime and place interactive controls inside:",
            "- `x in [info.safe_inset_left, info.width - info.safe_inset_right]`",
            "- `y in [info.safe_inset_top, info.height - info.safe_inset_bottom]`",
        ])
        return "\n".join(lines)

    try:
        mp_root = sim_bridge.resolve_micropixel_root()
    except RuntimeError as exc:
        return f"SDK repo not found locally: {exc}"

    sdk_dir = mp_root / "guest" / "sdk"
    topic_files: dict[str, list[Path]] = {
        "overview": [sdk_dir / "README.md"],
        "scene": [sdk_dir / "scene.hpp", sdk_dir / "geometry.hpp"],
        "ui": [
            sdk_dir / "ui" / "flex_container.hpp",
            sdk_dir / "ui" / "text_button.hpp",
            sdk_dir / "ui" / "label.hpp",
            sdk_dir / "ui" / "button.hpp",
        ],
        "direct_surface": [sdk_dir / "graphics.hpp"],
        "input": [sdk_dir / "application.hpp", sdk_dir / "gamepad.hpp"],
        "audio": [sdk_dir / "audio.hpp", sdk_dir / "tone_sequencer.hpp"],
        "sensors": [sdk_dir / "sensors.hpp", sdk_dir / "tilt_filter.hpp"],
        "storage": [sdk_dir / "storage.hpp"],
        "examples": [
            mp_root / "guest" / "apps" / "sdk-demo" / "src" / "main.cpp",
            mp_root / "guest" / "apps" / "snake" / "app.json",
        ],
    }
    chosen = topic_files.get(topic_norm, topic_files["overview"])
    chunks: list[str] = [f"# MicroPixel SDK Reference: {topic_norm}", f"SDK root: {sdk_dir}", ""]
    for p in chosen:
        if p.is_file():
            content = p.read_text(encoding="utf-8", errors="replace")
            if len(content) > 12000:
                content = content[:12000] + "\n... (truncated; read full file directly if needed)\n"
            chunks.append(f"## {p.relative_to(mp_root)}\n```\n{content}\n```")
    return "\n\n".join(chunks)


TOOLS: list[dict[str, Any]] = [
    {
        "name": "micropixel_init_app",
        "description": (
            "Scaffold a new canonical MicroPixel C++23 Guest app project (`app.json` + `src/main.cpp`). "
            "Use this before editing code when creating a new MicroPixel application."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "directory": {"type": "string", "description": "Absolute or workspace-relative directory for the new app project."},
                "appId": {"type": "string", "description": "Optional reverse-DNS app ID (e.g. 'local.pomodoro')."},
                "title": {"type": "string", "description": "Optional display name shown in App Hall."},
                "version": {"type": "string", "description": "SemVer major.minor.patch (default '0.1.0')."},
            },
            "required": ["directory"],
        },
    },
    {
        "name": "micropixel_build_and_preview",
        "description": (
            "Incrementally compile a MicroPixel C++23 Guest project into `.mpxsim` (using WASI-SDK; no `wamrc` needed), "
            "ensure the local Web Simulator is running with `--watch`, hot-reload the live browser preview automatically, "
            "and return build diagnostics + an inline PNG screenshot for immediate visual verification."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "projectDir": {"type": "string", "description": "Path to the MicroPixel app project containing app.json."},
                "board": {
                    "type": "string",
                    "description": "Target simulated board ID (default 'reterminal-d1001').",
                },
                "force": {"type": "boolean", "description": "Force full rebuild ignoring incremental object cache."},
                "openBrowser": {
                    "type": "boolean",
                    "description": "Open browser tab automatically if starting the simulator server for the first time (default true).",
                },
                "captureScreenshot": {
                    "type": "boolean",
                    "description": "Capture and return an inline PNG screenshot after hot-reload (default true).",
                },
                "waitMs": {
                    "type": "integer",
                    "description": "Milliseconds to wait after launch before taking screenshot (default 450).",
                },
            },
            "required": ["projectDir"],
        },
    },
    {
        "name": "micropixel_screenshot",
        "description": (
            "Capture a live PNG screenshot of the running MicroPixel Web Simulator (with automatic headless fallback if no browser tab is open) "
            "so you can visually inspect layout, typography, colors, and safe-area margins."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "savePath": {"type": "string", "description": "Optional file path to also save the PNG on disk."},
                "board": {"type": "string", "description": "Optional board ID used for headless fallback."},
            },
        },
    },
    {
        "name": "micropixel_interact",
        "description": (
            "Inject user interactions into the running MicroPixel simulator: touch taps, swipes, physical keys, IMU acceleration/gyro, and delays. "
            "Optionally captures and returns an updated PNG screenshot afterward."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "operations": {
                    "type": "array",
                    "description": "Ordered sequence of interaction operations.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "type": {
                                "type": "string",
                                "enum": ["tap", "swipe", "touch", "key", "imu", "wait"],
                            },
                            "x": {"type": "number"},
                            "y": {"type": "number"},
                            "x1": {"type": "number"},
                            "y1": {"type": "number"},
                            "x2": {"type": "number"},
                            "y2": {"type": "number"},
                            "holdMs": {"type": "integer"},
                            "durationMs": {"type": "integer"},
                            "steps": {"type": "integer"},
                            "phase": {"type": "string"},
                            "code": {"type": "string"},
                            "ax": {"type": "number"},
                            "ay": {"type": "number"},
                            "az": {"type": "number"},
                            "gx": {"type": "number"},
                            "gy": {"type": "number"},
                            "gz": {"type": "number"},
                            "ms": {"type": "integer"},
                        },
                        "required": ["type"],
                    },
                },
                "captureScreenshot": {"type": "boolean", "description": "Return screenshot after interactions (default true)."},
                "settleMs": {"type": "integer", "description": "Extra ms to wait before screenshot (default 180)."},
            },
            "required": ["operations"],
        },
    },
    {
        "name": "micropixel_switch_board",
        "description": (
            "Switch the simulated hardware board live (e.g. reterminal-d1001, metalio-claw4, m5stack-tab5, "
            "esp-mosaico, sensecap-watcher, esp-box-3) and optionally return a fresh screenshot to verify responsive layout."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "board": {"type": "string", "description": "Board profile ID to switch to."},
                "captureScreenshot": {"type": "boolean", "description": "Return screenshot on the new board (default true)."},
            },
            "required": ["board"],
        },
    },
    {
        "name": "micropixel_get_logs",
        "description": (
            "Read recent Guest/Host/ABI logs, active lifecycle state, and last panic/watchdog diagnostic from the simulator."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "afterSequence": {"type": "integer", "description": "Return logs with sequence > afterSequence (default 0)."},
                "source": {"type": "string", "enum": ["all", "app", "host", "abi"], "description": "Filter log source (default 'all')."},
                "limit": {"type": "integer", "description": "Maximum log entries to return (default 100)."},
            },
        },
    },
    {
        "name": "micropixel_sdk_reference",
        "description": (
            "Read authoritative MicroPixel C++23 Guest SDK documentation, headers, board geometry, and starter examples "
            "before writing code so APIs and safe insets are exact."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "topic": {
                    "type": "string",
                    "enum": ["overview", "scene", "ui", "direct_surface", "input", "audio", "sensors", "storage", "boards", "examples"],
                    "description": "SDK reference topic (default 'overview').",
                },
            },
        },
    },
]


def _text_block(obj: Any) -> dict[str, Any]:
    text = obj if isinstance(obj, str) else json.dumps(obj, ensure_ascii=False, indent=2)
    return {"type": "text", "text": text}


def _image_block(png_bytes: bytes) -> dict[str, Any]:
    return {
        "type": "image",
        "data": base64.b64encode(png_bytes).decode("ascii"),
        "mimeType": "image/png",
    }


def handle_tool_call(name: str, args: dict[str, Any]) -> dict[str, Any]:
    if name == "micropixel_sdk_reference":
        ref = _read_sdk_reference(str(args.get("topic") or "overview"))
        return {"content": [_text_block(ref)], "isError": False}

    if name == "micropixel_init_app":
        raw_dir = str(args.get("directory") or "").strip()
        if not raw_dir:
            return {"content": [_text_block({"ok": False, "error": "directory is required"})], "isError": True}
        res = sim_bridge.init_guest_project(
            Path(raw_dir),
            app_id=args.get("appId") or None,
            title=args.get("title") or None,
            version=str(args.get("version") or "0.1.0"),
        )
        return {"content": [_text_block(res)], "isError": not res.get("ok", False)}

    if name == "micropixel_build_and_preview":
        proj_raw = str(args.get("projectDir") or "").strip()
        if not proj_raw:
            return {"content": [_text_block({"ok": False, "error": "projectDir is required"})], "isError": True}
        proj_dir = Path(proj_raw).expanduser().resolve()
        board = str(args.get("board") or "reterminal-d1001").strip()
        force = bool(args.get("force", False))
        open_browser = bool(args.get("openBrowser", True))
        want_shot = bool(args.get("captureScreenshot", True))
        wait_ms = max(100, min(5000, int(args.get("waitMs", 450))))

        # Start the bridge server first WITHOUT opening the browser yet, then build `.mpxsim`
        # so the very first browser load immediately receives the built app (and any auto-detected CJK font pack).
        url, _health = ensure_sim_server_running(project_dir=proj_dir, board=board, open_browser=False)
        client = sim_bridge.SimControlClient(base_url=url, timeout=60.0)
        build_res = client.build_project(proj_dir, force=force, board=board)
        if not build_res.get("ok"):
            return {
                "content": [_text_block({**build_res, "simulatorUrl": url})],
                "isError": True,
            }

        opened_now = False
        if open_browser and not build_res.get("browserConnected"):
            opened_now = _maybe_open_sim_browser(url, board, allow_open=True)

        summary: dict[str, Any] = {
            "ok": True,
            "simulatorUrl": url,
            "board": board,
            "appId": build_res.get("appId"),
            "title": build_res.get("title"),
            "version": build_res.get("version"),
            "mpxsimPath": build_res.get("mpxsimPath"),
            "buildMs": build_res.get("buildMs"),
            "reloadToken": build_res.get("reloadToken"),
            "browserConnected": build_res.get("browserConnected"),
            "browserOpened": opened_now,
            "flashHint": (
                f"User can preview live at {url} and click 'Deploy' to compile RISC-V AOT in-browser "
                "(wamrc-riscv32.wasm) and flash via Web Serial."
            ),
        }

        content: list[dict[str, Any]] = []
        if want_shot:
            if build_res.get("browserConnected"):
                time.sleep(wait_ms / 1000.0)
                try:
                    png_bytes, w, h = client.capture_screenshot()
                    status = client.device_status()
                    logs = client.read_logs(after_sequence=0, limit=30)
                    summary["screenshot"] = {"source": "browser", "width": w, "height": h, "sha256": hashlib.sha256(png_bytes).hexdigest()}
                    summary["lifecycle"] = status.get("lifecycle")
                    summary["lastAppDiagnostic"] = status.get("lastAppDiagnostic")
                    summary["recentLogs"] = [e.get("message") for e in logs.get("entries", [])[-12:]]
                    content.append(_text_block(summary))
                    content.append(_image_block(png_bytes))
                    return {"content": content, "isError": False}
                except Exception as exc:
                    summary["browserScreenshotError"] = str(exc)

            # Headless fallback when no browser tab is open yet
            hl = capture_headless_screenshot(Path(build_res["mpxsimPath"]), board=board, wait_ms=wait_ms)
            if hl.get("ok"):
                summary["screenshot"] = {
                    "source": "headless",
                    "width": hl["width"],
                    "height": hl["height"],
                    "sha256": hl["sha256"],
                }
                verdict = hl.get("verdict") or {}
                if verdict:
                    summary["headlessPassed"] = verdict.get("passed")
                    summary["headlessDiagnostics"] = verdict.get("diagnostics")
                content.append(_text_block(summary))
                content.append(_image_block(hl["pngBytes"]))
                return {"content": content, "isError": False}
            summary["screenshotError"] = hl.get("error")

        return {"content": [_text_block(summary)], "isError": False}

    if name == "micropixel_screenshot":
        url = sim_bridge.SimControlClient.discover_url()
        health = _sim_health(url)
        if not health:
            return {
                "content": [_text_block({"ok": False, "error": "Simulator server is not running. Call micropixel_build_and_preview first."})],
                "isError": True,
            }
        client = sim_bridge.SimControlClient(base_url=url, timeout=15.0)
        save_path = Path(str(args["savePath"])).expanduser().resolve() if args.get("savePath") else None

        if health.get("browserConnected"):
            png_bytes, w, h = client.capture_screenshot()
            source = "browser"
        else:
            # Fallback to headless if a local app was built
            proj_dir = health.get("projectDir")
            board = str(args.get("board") or health.get("board") or "reterminal-d1001")
            if not proj_dir:
                return {
                    "content": [_text_block({"ok": False, "error": "No browser tab connected and no project built yet."})],
                    "isError": True,
                }
            mpxsim = sim_bridge.BUILD_ROOT / "live" / sim_bridge._project_slug(Path(proj_dir)) / f"{Path(proj_dir).name}.mpxsim"
            if not mpxsim.is_file():
                return {"content": [_text_block({"ok": False, "error": f"No built .mpxsim found at {mpxsim}"})], "isError": True}
            hl = capture_headless_screenshot(mpxsim, board=board)
            if not hl.get("ok"):
                return {"content": [_text_block(hl)], "isError": True}
            png_bytes, w, h = hl["pngBytes"], hl["width"], hl["height"]
            source = "headless"

        if save_path is not None:
            save_path.parent.mkdir(parents=True, exist_ok=True)
            save_path.write_bytes(png_bytes)

        meta = {
            "ok": True,
            "source": source,
            "board": health.get("board"),
            "activeAppId": health.get("activeAppId"),
            "width": w,
            "height": h,
            "sha256": hashlib.sha256(png_bytes).hexdigest(),
            "savedTo": str(save_path) if save_path else None,
        }
        return {"content": [_text_block(meta), _image_block(png_bytes)], "isError": False}

    if name == "micropixel_interact":
        ops = args.get("operations")
        if not isinstance(ops, list) or not ops:
            return {"content": [_text_block({"ok": False, "error": "operations must be a non-empty array"})], "isError": True}
        want_shot = bool(args.get("captureScreenshot", True))
        settle_ms = max(0, min(5000, int(args.get("settleMs", 180))))

        url = sim_bridge.SimControlClient.discover_url()
        health = _sim_health(url)
        if not health:
            return {"content": [_text_block({"ok": False, "error": "Simulator server is not running."})], "isError": True}
        client = sim_bridge.SimControlClient(base_url=url, timeout=20.0)

        if health.get("browserConnected"):
            res = client.input_sequence(ops)
            if settle_ms > 0:
                time.sleep(settle_ms / 1000.0)
            out: dict[str, Any] = {"ok": res.get("status") == "succeeded", "source": "browser", "result": res}
            if want_shot:
                png_bytes, w, h = client.capture_screenshot()
                out["screenshot"] = {"width": w, "height": h, "sha256": hashlib.sha256(png_bytes).hexdigest()}
                return {"content": [_text_block(out), _image_block(png_bytes)], "isError": not out["ok"]}
            return {"content": [_text_block(out)], "isError": not out["ok"]}

        # Headless fallback
        proj_dir = health.get("projectDir")
        board = str(health.get("board") or "reterminal-d1001")
        if not proj_dir:
            return {"content": [_text_block({"ok": False, "error": "No browser tab connected and no project built."})], "isError": True}
        mpxsim = sim_bridge.BUILD_ROOT / "live" / sim_bridge._project_slug(Path(proj_dir)) / f"{Path(proj_dir).name}.mpxsim"
        hl = capture_headless_screenshot(mpxsim, board=board, wait_ms=settle_ms + 150, operations=ops)
        if not hl.get("ok"):
            return {"content": [_text_block(hl)], "isError": True}
        out = {
            "ok": True,
            "source": "headless",
            "screenshot": {"width": hl["width"], "height": hl["height"], "sha256": hl["sha256"]},
        }
        return {"content": [_text_block(out), _image_block(hl["pngBytes"])], "isError": False}

    if name == "micropixel_switch_board":
        board = str(args.get("board") or "").strip()
        if not board:
            return {"content": [_text_block({"ok": False, "error": "board is required"})], "isError": True}
        want_shot = bool(args.get("captureScreenshot", True))
        url, health = ensure_sim_server_running(board=board, open_browser=False)
        client = sim_bridge.SimControlClient(base_url=url, timeout=15.0)
        res = client.switch_board(board)
        if want_shot:
            time.sleep(0.35)
            shot_res = handle_tool_call("micropixel_screenshot", {"board": board})
            if not shot_res.get("isError"):
                shot_res["content"].insert(0, _text_block({"switchedBoard": board, "bridgeResult": res}))
                return shot_res
        return {"content": [_text_block({"ok": bool(res.get("ok", True)), "board": board, "result": res})], "isError": False}

    if name == "micropixel_get_logs":
        url = sim_bridge.SimControlClient.discover_url()
        health = _sim_health(url)
        if not health:
            return {"content": [_text_block({"ok": False, "error": "Simulator server is not running."})], "isError": True}
        client = sim_bridge.SimControlClient(base_url=url, timeout=10.0)
        logs = client.read_logs(
            after_sequence=int(args.get("afterSequence", 0)),
            source=str(args.get("source", "all")),
            limit=int(args.get("limit", 100)),
        )
        status = client.device_status()
        err = client.last_app_error()
        return {
            "content": [
                _text_block(
                    {
                        "ok": True,
                        "health": health,
                        "status": status,
                        "lastError": err.get("error"),
                        "logs": logs,
                    }
                )
            ],
            "isError": False,
        }

    return {"content": [_text_block({"ok": False, "error": f"Unknown tool: {name}"})], "isError": True}


def handle_rpc_request(msg: dict[str, Any]) -> dict[str, Any] | None:
    req_id = msg.get("id")
    method = msg.get("method", "")
    params = msg.get("params") or {}

    if method == "notifications/initialized" or method.startswith("notifications/"):
        return None

    if method == "ping":
        return {"jsonrpc": "2.0", "id": req_id, "result": {}}

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": params.get("protocolVersion") or PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": SERVER_INFO,
            },
        }

    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}}

    if method == "tools/call":
        tool_name = str(params.get("name") or "")
        tool_args = params.get("arguments") or {}
        try:
            result = handle_tool_call(tool_name, tool_args)
        except Exception as exc:
            result = {"content": [_text_block({"ok": False, "error": str(exc)})], "isError": True}
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    return {
        "jsonrpc": "2.0",
        "id": req_id,
        "error": {"code": -32601, "message": f"Method not found: {method}"},
    }


def serve_stdio() -> int:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError as exc:
            err_resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
            sys.stdout.write(json.dumps(err_resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue

        resp = handle_rpc_request(msg)
        if resp is not None:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(serve_stdio())
