#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Zero-config self-bootstrapping CLI for MicroPixel Vibe Coding.

Allows any local AI coding agent (pi, Claude Code, Cursor, Codex, Antigravity, OpenCode, etc.)
or developer to prepare the environment, scaffold apps, incrementally compile + hot-reload the
live Web Simulator, capture PNG screenshots for visual self-review, inject touch/key/IMU
interactions, and switch target boards—all in a single session with no MCP or local `wamrc`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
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

MICROPIXEL_SDK_LATEST_URL = "https://micropixel.ai/docs/releases/sdk/latest.json"
WASI_SDK_VERSION = "33.0"
WASI_SDK_TAG = "wasi-sdk-33"
CACHE_BASE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel"
DESKTOP_WATCHDOG_RISK_THRESHOLD_MS = 50.0


def _hardware_watchdog_warning(status: dict[str, Any] | None) -> str | None:
    if not isinstance(status, dict):
        return None
    quotas = status.get("quotas")
    if not isinstance(quotas, dict):
        return None
    peak = quotas.get("watchdogPeakMs")
    if not isinstance(peak, (int, float)) or peak <= DESKTOP_WATCHDOG_RISK_THRESHOLD_MS:
        return None
    return (
        f"Desktop continuous Guest compute peaked at {peak:.1f} ms "
        f"(> {DESKTOP_WATCHDOG_RISK_THRESHOLD_MS:.0f} ms risk threshold). "
        "Physical ESP32-P4/S3 hardware enforces a 1000 ms continuous-compute watchdog and runs ~15-30x slower "
        "than desktop JIT; heavy startup baking or per-pixel trig loops may hit `run/watchdog_timeout` on device. "
        "Optimize loops or call a Host ABI (e.g. `app.clock().Now()`) between heavy setup stages."
    )

BOARD_SUMMARY = [
    ("reterminal-d1001", "Seeed reTerminal D1001", "ESP32-P4 (RISC-V)", "800x1280 portrait", "inset=0 (Lua full 800x1280 or 480x480 compat)", "touch, 6-axis IMU, ES8311 audio, battery, zero-compile Lua + WAMR"),
    ("xiao-pocket", "Seeed XIAO Pocket", "ESP32-S3", "480x480 square", "inset=0", "touch, 6-axis IMU, audio, battery, native Pocket Lua 5.4.9"),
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
        raise RuntimeError(
            "pnpm is not installed. Install Node.js >= 22 and pnpm (`corepack enable && corepack prepare pnpm@10 --activate`)."
        )
    print("[setup] Installing Node dependencies and building Web Simulator...", file=sys.stderr, flush=True)
    subprocess.run([pnpm, "install", "--frozen-lockfile"], cwd=str(REPO_ROOT), check=True)
    subprocess.run([pnpm, "run", "build"], cwd=str(REPO_ROOT), check=True)
    return True


def _sim_health(base_url: str, timeout: float = 1.5) -> dict[str, Any] | None:
    try:
        with urllib.request.urlopen(f"{base_url.rstrip('/')}/api/sim/health", timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def ensure_sim_server_running(*, board: str = "reterminal-d1001", open_browser: bool = False) -> tuple[str, dict[str, Any]]:
    """Ensure local `sim_bridge.py` is running; spawn detached with `--watch` if needed."""
    discovered = sim_bridge.SimControlClient.discover_url()
    health = _sim_health(discovered)
    if health and health.get("ok"):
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

    log_dir = REPO_ROOT / "build"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_file = (log_dir / "sim-bridge-vibe.log").open("ab")
    subprocess.Popen(
        cmd,
        cwd=str(REPO_ROOT),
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
    raise RuntimeError(f"Timed out starting MicroPixel Web Simulator at {url} (see {log_dir / 'sim-bridge-vibe.log'})")


def capture_headless_screenshot(
    mpxsim_path: Path,
    *,
    board: str = "reterminal-d1001",
    wait_ms: int = 350,
    operations: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Fallback visual capture via `@micropixel/cli-headless` when no browser tab is open."""
    runner = REPO_ROOT / "packages" / "cli-headless" / "dist" / "run-scenario.js"
    if not runner.is_file():
        return {"ok": False, "error": f"Headless runner not built: {runner}. Run `python3 scripts/vibe.py setup` first."}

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

    with tempfile.TemporaryDirectory(prefix="mpx-vibe-headless-") as tmp:
        tmp_dir = Path(tmp)
        scen_path = tmp_dir / "scenario.json"
        out_dir = tmp_dir / "out"
        out_dir.mkdir()
        scen_path.write_text(
            json.dumps({"name": "vibe-preview", "board": board, "operations": ops}),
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


def _read_pocket_lua_sdk_doc(topic: str) -> str:
    if topic == "lua-examples":
        import struct
        import zipfile

        chunks = ["# Pocket Lua Zero-Compile Examples (from artifacts/pocket-apps)", ""]
        apps_dir = REPO_ROOT / "artifacts" / "pocket-apps"
        for name in ("hello-lua.ccapp", "snake-touch.ccapp", "imu-indicator.ccapp"):
            ccapp = apps_dir / name
            if not ccapp.is_file():
                continue
            with zipfile.ZipFile(ccapp) as zf:
                b = zf.read("app.lua.bundle")
                _ver, cnt, _idx_bytes, _tot = struct.unpack_from("<HHII", b, 4)
                cur = 16
                for _ in range(cnt):
                    plen, _, off, length = struct.unpack_from("<HHII", b, cur)
                    p = b[cur + 44 : cur + 44 + plen].decode("utf-8", errors="replace")
                    cur += 44 + plen
                    if p == "lua/main.lua":
                        src = b[off : off + length].decode("utf-8", errors="replace")
                        chunks.append(f"## {name} (`lua/main.lua`)\n```lua\n{src}\n```")
        return "\n\n".join(chunks)

    if topic == "lua-ui":
        sdk_path = REPO_ROOT / "artifacts" / "pocket-codecraft-sdk.json"
        ui_src = ""
        if sdk_path.is_file():
            sdk_map = json.loads(sdk_path.read_text(encoding="utf-8"))
            ui_src = str(sdk_map.get("sdk/codecraft/ui.lua") or "")
        return (
            "# Pocket Lua UI (`codecraft.ui` / CCUI v2)\n\n"
            "## Core Widgets & Layout\n"
            "- `ui.column(children, { gap=8, padding=0, main_align=0, cross_align=3 })` — vertical stack (`cross_align`: 0=start, 1=center, 2=end, 3=stretch)\n"
            "- `ui.row(children, { gap=8, padding=0, main_align=0, cross_align=3 })` — horizontal stack\n"
            "- `ui.stack(children, { padding=0, horizontal_align=0, vertical_align=0 })` — layered Z-stack\n"
            "- `ui.list(children, opts)` — vertical list\n"
            "- `ui.text(str, font_px, { bold=false, align=0|1|2, max_lines=0 })` — text label (`align`: 0=left, 1=center, 2=right; `<= 511` bytes)\n"
            "- `ui.gauge(value, min, max, label)` — progress / meter bar\n"
            "- `ui.space(px)` / `ui.expand(weight)` — fixed spacer / flexible weight spacer\n"
            "- Size modifiers on any node: `.fixed(px)`, `.fill()`, `.weight(w)`\n"
            "- `ui.button(label, width, height, selected)` — convenience canvas button\n"
            "- `ui.hit_test({ x=..., y=..., width=..., height=... }, px, py)` — hit-test helper\n\n"
            "## 2D Drawing Canvas (`ui.canvas(width, height)`)\n"
            "- `ui.rgb(r, g, b)` -> RGB565 integer color (0..65535)\n"
            "- `c = ui.canvas(w, h)` (up to 768 draw commands, encoded CCUI payload <= 49152 bytes):\n"
            "  - `c.rect(x, y, w, h, filled, color)` — filled or stroked rectangle\n"
            "  - `c.line(x1, y1, x2, y2, color)` — 1px line\n"
            "  - `c.text(x, y, text, font_px, color)` — positioned text inside canvas\n"
            "  - `c.sprite(x, y, ui.bitmap(bw, bh, rgb565_bytes, color_key))` — 1..64px RGB565 sprite\n"
            "- Note: Use `cc.surface.width` and `cc.surface.height` so your canvas adapts cleanly to both D1001 `800x1280` (`surface: \"portrait\"`) and XIAO Pocket `480x480` (`surface: \"square\"`).\n\n"
            + (f"## Reference: `sdk/codecraft/ui.lua`\n```lua\n{ui_src[:7000]}\n```\n" if ui_src else "")
        )

    return """# Pocket Lua 5.4.9 Zero-Compile SDK Reference (Default MicroPixel Vibe Coding Engine)

Build interactive apps & games for **reTerminal D1001 (800x1280)** and **Seeed XIAO Pocket (480x480)** in pure Lua 5.4.9 — **zero compilation**, millisecond `.ccapp` packaging, instant browser preview, and one-click Web Serial deployment directly to hardware (no WASI-SDK, no clang, no `wamrc`).

## Project Layout
```text
workspace-apps/<app-name>/
├── app.json          # Manifest v4 ("runtime": "lua", "surface": "portrait"|"square", "targets": ["d1001", "pocket"])
└── lua/
    └── main.lua      # Entry module returning cc.app({ ... })
```
Additional Lua modules can be placed under `lua/<mod>.lua` and loaded with `require('<mod>')`.

## App Lifecycle (`local cc = require('codecraft')`)
Return `cc.app({ ... })` from `lua/main.lua`:
- `on_start()` — called once after initial `cc.surface` (`{ width, height, revision }`) is delivered.
- `on_input(event)` — touch & gesture events:
  - `event.input_kind == 1`: **Tap** at `(event.x, event.y)` (logical coordinates matching `cc.surface.width x cc.surface.height`).
  - `event.input_kind == 2`: **Touch / Swipe**:
    - `event.code == 0`: pointer down / move at `(event.x, event.y)`
    - `event.code == 1`: swipe Left
    - `event.code == 2`: swipe Right
    - `event.code == 3`: swipe Up
    - `event.code == 4`: swipe Down
- `on_timer(timer_id)` — called when a timer created with `cc.start_timer(delay_ms, period_ms)` fires (`cc.cancel_timer(id)` to stop).
- `on_event(event)` — raw capability response/telemetry hook (forward to `require('pocket._rpc').dispatch(event)` when using `pocket.*` async APIs).
- `on_suspend()` / `on_resume()` / `on_stop()` — lifecycle hooks.
- `render()` — return a `codecraft.ui` root node; call `cc.invalidate()` whenever state changes to schedule a re-render.
- `cc.log(msg)` — write to simulator DevTools & device serial log.
- `cc.now_ms()` — monotonic milliseconds.

## Built-in Hardware Capabilities (`require('pocket.*')`)
Declare required/optional capabilities in `app.json` (`capabilities.required` / `capabilities.optional`):
- `display.surface@1` — `cc.surface.width`, `cc.surface.height` (on D1001: `800x1280` when `surface: "portrait"`, or `480x480` scaled + bottom tactile D-Pad + live `FULL 800x1280` toggle when `surface: "square"`).
- `input.gestures@1` — `require('pocket.input')` for tap/swipe helpers.
- `imu.sample@1` — `require('pocket.imu')` (`imu.read(cb)`, `imu.subscribe(interval_ms, cb)` -> `{ ax_mg, ay_mg, az_mg, gx_mdps, gy_mdps, gz_mdps }`).
- `audio.playback@1` — `require('pocket.audio')` (`audio.play_tone(freq_hz, duration_ms, cb)`, `audio.stop(cb)`).
- `storage.kv@1` — `require('pocket.storage')` (`storage.get(key, cb)`, `storage.set(key, val, cb)`, `storage.delete(key, cb)` — NVS-backed on D1001).
- `power.status@1` / `clock@1` / `device.status@1` — battery, wall clock, heap stats.

## Hard Sandbox Constraints
- Lua 5.4.9 sandbox: no `io`, `os.execute`, `debug`, `package.loadlib`, or raw sockets.
- Keep `render()` fast and pure; total encoded CCUI payload must stay `<= 49152` bytes and canvas commands `< 768`.
- On D1001 `surface: "portrait"` (800x1280), firmware automatically reserves top `64px` and bottom `96px` safe insets around the CCUI root so interactive areas never collide with MicroPixel's top Control Center or bottom Home swipe gesture; avoid placing critical touch targets in the bottom-right `480x480` mode pill (`x=620..780, y=1128..1184`).
- Read more: `python3 scripts/vibe.py sdk lua-ui`, `python3 scripts/vibe.py sdk lua-examples`, `python3 scripts/vibe.py sdk boards`.
"""


def read_sdk_reference(topic: str = "lua") -> str:
    topic_norm = (topic or "lua").strip().lower()
    if topic_norm in ("lua", "lua-ui", "lua-examples"):
        return _read_pocket_lua_sdk_doc(topic_norm)
    if topic_norm == "boards":
        lines = [
            "# Supported MicroPixel & XIAO Pocket Boards",
            "",
            "| Board ID | Device | Chip | Display | Safe Inset / Mode | Key Peripherals |",
            "|---|---|---|---|---|---|",
        ]
        for row in BOARD_SUMMARY:
            lines.append(f"| `{row[0]}` | {row[1]} | {row[2]} | {row[3]} | {row[4]} | {row[5]} |")
        lines.extend([
            "",
            "For **zero-compile Pocket Lua apps** (default): read `cc.surface.width` and `cc.surface.height` at runtime so your UI adapts cleanly to both `reterminal-d1001` (`800x1280` portrait or `480x480` compat) and `xiao-pocket` (`480x480` square).",
            "For **C++23 Wasm apps** (optional): read `const auto info = app.graphics().info();` at runtime and place interactive controls inside:",
            "- `x in [info.safe_inset_left, info.width - info.safe_inset_right]`",
            "- `y in [info.safe_inset_top, info.height - info.safe_inset_bottom]`",
        ])
        return "\n".join(lines)

    try:
        mp_root = sim_bridge.resolve_micropixel_root()
    except RuntimeError as exc:
        return f"C++23 SDK not found locally (only needed for --runtime cpp): {exc}"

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
    chunks: list[str] = [f"# MicroPixel C++23 SDK Reference: {topic_norm}", f"SDK root: {sdk_dir}", ""]
    for p in chosen:
        if p.is_file():
            content = p.read_text(encoding="utf-8", errors="replace")
            if len(content) > 12000:
                content = content[:12000] + "\n... (truncated; read full file directly if needed)\n"
            chunks.append(f"## {p.relative_to(mp_root)}\n```\n{content}\n```")
    return "\n\n".join(chunks)


def _find_live_package(proj_dir: Path) -> Path | None:
    live_dir = sim_bridge.BUILD_ROOT / "live" / sim_bridge._project_slug(proj_dir)
    for ext in (".ccapp", ".mpxsim"):
        cand = live_dir / f"{proj_dir.name}{ext}"
        if cand.is_file():
            return cand
    return None


def _write_png(png_bytes: bytes, out_path: Path) -> str:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(png_bytes)
    return str(out_path.resolve())


def _print_json(obj: Any) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=2))


def cmd_setup(args: argparse.Namespace) -> int:
    built_now = ensure_simulator_built()
    pocket_wasm = REPO_ROOT / "artifacts" / "pocket-lua.wasm"
    pocket_sdk = REPO_ROOT / "artifacts" / "pocket-codecraft-sdk.json"
    lua_ready = pocket_wasm.is_file() and pocket_sdk.is_file()

    result: dict[str, Any] = {
        "ok": lua_ready,
        "defaultRuntime": "lua",
        "luaRuntimeReady": lua_ready,
        "pocketLuaWasm": str(pocket_wasm) if pocket_wasm.is_file() else None,
        "pocketCodecraftSdk": str(pocket_sdk) if pocket_sdk.is_file() else None,
        "simulatorBuiltNow": built_now,
    }
    if not lua_ready:
        result["error"] = "Missing bundled artifacts/pocket-lua.wasm or artifacts/pocket-codecraft-sdk.json"

    if args.cpp:
        sdk_root = ensure_micropixel_sdk(allow_download=not args.skip_download)
        wasi_sdk = ensure_wasi_sdk(allow_download=not args.skip_download)
        result["sdkRoot"] = str(sdk_root)
        result["wasiSdk"] = str(wasi_sdk)

    discovered = sim_bridge.SimControlClient.discover_url()
    health = _sim_health(discovered)
    result["simulatorRunning"] = bool(health and health.get("ok"))
    result["simulatorUrl"] = discovered if (health and health.get("ok")) else None
    _print_json(result)
    return 0 if result["ok"] else 1


def cmd_init(args: argparse.Namespace) -> int:
    if args.runtime == "cpp":
        res = sim_bridge.init_guest_project(
            Path(args.directory),
            app_id=args.app_id,
            title=args.title,
            version=args.version,
        )
    else:
        res = sim_bridge.init_lua_project(
            Path(args.directory),
            app_id=args.app_id,
            title=args.title,
            version=args.version,
            surface=args.surface,
        )
    _print_json(res)
    return 0 if res.get("ok") else 1


def cmd_preview(args: argparse.Namespace) -> int:
    proj = Path(args.project_dir).expanduser().resolve()
    board = str(args.board or "reterminal-d1001").strip()
    wait_ms = max(100, min(5000, int(args.wait_ms)))
    out_png = None if args.no_screenshot else (args.out or (proj / "build" / "preview.png"))

    url, _health = ensure_sim_server_running(board=board, open_browser=args.open_browser)
    client = sim_bridge.SimControlClient(base_url=url, timeout=60.0)
    build_res = client.build_project(proj, force=args.force, board=board)
    if not build_res.get("ok"):
        _print_json({**build_res, "simulatorUrl": url})
        return 1

    summary: dict[str, Any] = {
        "ok": True,
        "runtime": build_res.get("runtime", "cpp"),
        "packageFormat": build_res.get("packageFormat", "mpxsim"),
        "simulatorUrl": url,
        "board": board,
        "appId": build_res.get("appId"),
        "title": build_res.get("title"),
        "version": build_res.get("version"),
        "ccappPath": build_res.get("ccappPath"),
        "mpxsimPath": build_res.get("mpxsimPath"),
        "buildMs": build_res.get("buildMs"),
        "reloadToken": build_res.get("reloadToken"),
        "browserConnected": build_res.get("browserConnected"),
    }

    if out_png is not None:
        if build_res.get("browserConnected"):
            time.sleep(wait_ms / 1000.0)
            try:
                png_bytes, w, h = client.capture_screenshot()
                status = client.device_status()
                logs = client.read_logs(after_sequence=0, limit=30)
                summary["screenshot"] = {"source": "browser", "width": w, "height": h, "sha256": hashlib.sha256(png_bytes).hexdigest()}
                summary["screenshotPath"] = _write_png(png_bytes, out_png)
                summary["lifecycle"] = status.get("lifecycle")
                summary["lastAppDiagnostic"] = status.get("lastAppDiagnostic")
                summary["watchdogPeakMs"] = (status.get("quotas") or {}).get("watchdogPeakMs")
                wd_warn = _hardware_watchdog_warning(status)
                if wd_warn:
                    summary["hardwareWatchdogWarning"] = wd_warn
                summary["recentLogs"] = [e.get("message") for e in logs.get("entries", [])[-12:]]
                _print_json(summary)
                return 0
            except Exception as exc:
                summary["browserScreenshotError"] = str(exc)

        pkg_path = Path(build_res["mpxsimPath"])
        hl = capture_headless_screenshot(pkg_path, board=board, wait_ms=wait_ms)
        if hl.get("ok"):
            summary["screenshot"] = {
                "source": "headless",
                "width": hl["width"],
                "height": hl["height"],
                "sha256": hl["sha256"],
            }
            summary["screenshotPath"] = _write_png(hl["pngBytes"], out_png)
            verdict = hl.get("verdict") or {}
            if verdict:
                summary["headlessPassed"] = verdict.get("passed")
                summary["headlessDiagnostics"] = verdict.get("diagnostics")
                if verdict.get("failures"):
                    summary["headlessFailures"] = verdict.get("failures")
        else:
            summary["screenshotError"] = hl.get("error")

    _print_json(summary)
    return 0


def cmd_screenshot(args: argparse.Namespace) -> int:
    url = sim_bridge.SimControlClient.discover_url()
    health = _sim_health(url)
    if not health:
        _print_json({"ok": False, "error": "Simulator server is not running. Run `python3 scripts/vibe.py preview <dir>` first."})
        return 1
    client = sim_bridge.SimControlClient(base_url=url, timeout=15.0)

    if health.get("browserConnected"):
        png_bytes, w, h = client.capture_screenshot()
        source = "browser"
    else:
        proj_dir = health.get("projectDir")
        board = str(args.board or health.get("board") or "reterminal-d1001")
        if not proj_dir:
            _print_json({"ok": False, "error": "No browser tab connected and no project built yet."})
            return 1
        pkg_path = _find_live_package(Path(proj_dir))
        if pkg_path is None:
            _print_json({"ok": False, "error": f"No built .ccapp or .mpxsim found for {proj_dir}"})
            return 1
        hl = capture_headless_screenshot(pkg_path, board=board)
        if not hl.get("ok"):
            _print_json(hl)
            return 1
        png_bytes, w, h = hl["pngBytes"], hl["width"], hl["height"]
        source = "headless"

    saved_to = _write_png(png_bytes, args.out)
    _print_json(
        {
            "ok": True,
            "source": source,
            "board": args.board or health.get("board"),
            "activeAppId": health.get("activeAppId"),
            "width": w,
            "height": h,
            "sha256": hashlib.sha256(png_bytes).hexdigest(),
            "screenshotPath": saved_to,
        }
    )
    return 0


def cmd_interact(args: argparse.Namespace) -> int:
    ops = json.loads(args.ops)
    if not isinstance(ops, list) or not ops:
        _print_json({"ok": False, "error": "--ops must be a non-empty JSON array"})
        return 1
    settle_ms = max(0, min(5000, int(args.settle_ms)))
    url = sim_bridge.SimControlClient.discover_url()
    health = _sim_health(url)
    if not health:
        _print_json({"ok": False, "error": "Simulator server is not running."})
        return 1
    client = sim_bridge.SimControlClient(base_url=url, timeout=20.0)

    if health.get("browserConnected"):
        res = client.input_sequence(ops)
        if settle_ms > 0:
            time.sleep(settle_ms / 1000.0)
        out: dict[str, Any] = {"ok": res.get("status") == "succeeded", "source": "browser", "result": res}
        if not args.no_screenshot:
            png_bytes, w, h = client.capture_screenshot()
            out["screenshot"] = {"width": w, "height": h, "sha256": hashlib.sha256(png_bytes).hexdigest()}
            out["screenshotPath"] = _write_png(png_bytes, args.out)
        _print_json(out)
        return 0 if out["ok"] else 1

    proj_dir = health.get("projectDir")
    board = str(health.get("board") or "reterminal-d1001")
    if not proj_dir:
        _print_json({"ok": False, "error": "No browser tab connected and no project built."})
        return 1
    pkg_path = _find_live_package(Path(proj_dir))
    if pkg_path is None:
        _print_json({"ok": False, "error": f"No built .ccapp or .mpxsim found for {proj_dir}"})
        return 1
    hl = capture_headless_screenshot(pkg_path, board=board, wait_ms=settle_ms + 150, operations=ops)
    if not hl.get("ok"):
        _print_json(hl)
        return 1
    out = {
        "ok": True,
        "source": "headless",
        "screenshot": {"width": hl["width"], "height": hl["height"], "sha256": hl["sha256"]},
    }
    if not args.no_screenshot:
        out["screenshotPath"] = _write_png(hl["pngBytes"], args.out)
    _print_json(out)
    return 0


def cmd_board(args: argparse.Namespace) -> int:
    board = str(args.board_id).strip()
    url, _health = ensure_sim_server_running(board=board, open_browser=False)
    client = sim_bridge.SimControlClient(base_url=url, timeout=15.0)
    res = client.switch_board(board)
    if not args.no_screenshot:
        time.sleep(0.35)
        out_png = args.out or Path(f"build/board-{board}.png")
        shot_ns = argparse.Namespace(out=out_png, board=board)
        return cmd_screenshot(shot_ns)
    _print_json({"ok": bool(res.get("ok", True)), "board": board, "result": res})
    return 0


def cmd_logs(args: argparse.Namespace) -> int:
    url = sim_bridge.SimControlClient.discover_url()
    health = _sim_health(url)
    if not health:
        _print_json({"ok": False, "error": "Simulator server is not running."})
        return 1
    client = sim_bridge.SimControlClient(base_url=url, timeout=10.0)
    status = client.device_status()
    out: dict[str, Any] = {
        "ok": True,
        "health": health,
        "status": status,
        "lastError": client.last_app_error().get("error"),
        "logs": client.read_logs(after_sequence=args.after, source=args.source, limit=args.limit),
    }
    wd_warn = _hardware_watchdog_warning(status)
    if wd_warn:
        out["hardwareWatchdogWarning"] = wd_warn
    _print_json(out)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Zero-compile MicroPixel & XIAO Pocket Lua Vibe Coding CLI for local AI agents."
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_setup = sub.add_parser(
        "setup",
        help="Verify Web Simulator & bundled Pocket Lua 5.4.9 runtime (zero compiler download by default; pass --cpp for legacy C++23 WASI-SDK)",
    )
    p_setup.add_argument("--cpp", action="store_true", help="Also install optional C++23 Guest SDK and WASI-SDK 33")
    p_setup.add_argument("--skip-download", action="store_true", help="Fail instead of downloading missing optional C++ SDK/WASI-SDK")

    p_init = sub.add_parser("init", help="Scaffold a new zero-compile Pocket Lua app (default) or optional C++23 Guest app")
    p_init.add_argument("directory", help="Target directory for the new app project")
    p_init.add_argument("--runtime", choices=("lua", "cpp"), default="lua", help="App runtime (default: lua zero-compile)")
    p_init.add_argument("--surface", choices=("portrait", "square", "landscape"), default="portrait", help="Lua display surface layout (default: portrait for D1001 800x1280; square for XIAO Pocket 480x480)")
    p_init.add_argument("--app-id", dest="app_id", default=None)
    p_init.add_argument("--title", default=None)
    p_init.add_argument("--version", default="0.1.0")

    p_prev = sub.add_parser("preview", help="Pack Lua .ccapp (zero-compile) or build C++ .mpxsim, hot-reload browser simulator, and capture screenshot")
    p_prev.add_argument("project_dir", help="Path to app project containing lua/main.lua or app.json")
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
    p_board.add_argument("board_id", help="Board ID (e.g. reterminal-d1001, xiao-pocket, metalio-claw4, esp-mosaico)")
    p_board.add_argument("--out", type=Path, default=None)
    p_board.add_argument("--no-screenshot", action="store_true")

    p_logs = sub.add_parser("logs", help="Read simulator logs and runtime diagnostics")
    p_logs.add_argument("--after", type=int, default=0)
    p_logs.add_argument("--source", choices=("all", "app", "host", "abi"), default="all")
    p_logs.add_argument("--limit", type=int, default=100)

    p_sdk = sub.add_parser("sdk", help="Print authoritative Pocket Lua (default) or C++23 SDK reference")
    p_sdk.add_argument(
        "topic",
        nargs="?",
        default="lua",
        choices=("lua", "lua-ui", "lua-examples", "boards", "overview", "scene", "ui", "direct_surface", "input", "audio", "sensors", "storage", "examples"),
    )

    args = parser.parse_args(argv)

    if args.cmd == "setup":
        return cmd_setup(args)
    if args.cmd == "init":
        return cmd_init(args)
    if args.cmd == "preview":
        return cmd_preview(args)
    if args.cmd == "screenshot":
        return cmd_screenshot(args)
    if args.cmd == "interact":
        return cmd_interact(args)
    if args.cmd == "board":
        return cmd_board(args)
    if args.cmd == "logs":
        return cmd_logs(args)
    if args.cmd == "sdk":
        print(read_sdk_reference(args.topic))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
