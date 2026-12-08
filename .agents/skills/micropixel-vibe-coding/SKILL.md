---
name: micropixel-vibe-coding
description: Create, iteratively preview, visually verify, and prepare zero-compile Pocket Lua 5.4.9 apps (.lua / .ccapp) for Seeed reTerminal D1001 and Seeed XIAO Pocket using the zero-config MicroPixel Web Simulator (`scripts/vibe.py`) with instant hot-reload, screenshots, input injection, and one-click zero-compile Web Serial deployment.
---

# MicroPixel Vibe Coding Skill (Lua-First, Zero-Compile)

Use this skill whenever a user wants to create, edit, debug, or polish an app or game for **Seeed reTerminal D1001 (800×1280)** or **Seeed XIAO Pocket (480×480)** without requiring compilation or physical hardware during development.

**Core Principle**: Default to **zero-compile Pocket Lua 5.4.9 (`lua/main.lua` → `.ccapp`)**. No C++, no WASI-SDK, no `clang`, no `wamrc`, and no ESP-IDF are needed—changes pack in < 5 ms, hot-reload live in the browser simulator, and deploy directly to D1001 via Web Serial without any AOT compile step. Only use `--runtime cpp` if the user explicitly requests a C++23 Wasm app.

## Zero-Config CLI Commands (`python3 scripts/vibe.py`)

Works identically in every AI coding agent (`pi`, Claude Code, Cursor, Codex, Antigravity, OpenCode, etc.) with zero MCP setup:

- `python3 scripts/vibe.py setup` — verifies Web Simulator build + bundled `pocket-lua.wasm` & `pocket-codecraft-sdk.json` (zero compiler download; add `--cpp` only if user requests C++23)
- `python3 scripts/vibe.py sdk [lua|lua-ui|lua-examples|boards]` — read authoritative Pocket Lua 5.4.9 (`codecraft`, `codecraft.ui`, `pocket.*`) docs & working examples
- `python3 scripts/vibe.py init <dir> --app-id <id> --title "<Title>" --surface portrait|square` — scaffold zero-compile `app.json` + `lua/main.lua` (defaults to `--runtime lua --surface portrait`)
- `python3 scripts/vibe.py preview <dir> --board reterminal-d1001 --out <png> --open` — packs `.ccapp` in milliseconds (no compilation), auto-starts `sim_bridge.py --watch`, hot-reloads the live browser tab, and saves a PNG screenshot (automatically falls back to headless `pocket-lua.wasm` rendering if no browser tab is open)
- `python3 scripts/vibe.py interact --ops '<json>' --out <png>` — inject `tap`, `swipe`, `key`, `imu`, `wait` and save the resulting screenshot
- `python3 scripts/vibe.py board <board-id> --out <png>` — switch board live (`reterminal-d1001`, `xiao-pocket`, etc.) and capture a screenshot
- `python3 scripts/vibe.py screenshot --out <png>` / `logs` — capture frame or read Lua logs/diagnostics

## Seamless Zero-Compile Lua Vibe Coding Loop

Always execute this loop autonomously—never ask the user to manually compile, drag-and-drop `.ccapp` files, or refresh the browser:

1. **Clarify requirements briefly & verify environment**:
   - Check `workspace-apps/` for existing projects. Ask what app/game to build (or update) and target board (default `reterminal-d1001`, 800×1280 portrait) if not yet stated.
   - Run `python3 scripts/vibe.py setup` once.
2. **Ground yourself in the Pocket Lua SDK**:
   - Read `python3 scripts/vibe.py sdk lua`, `python3 scripts/vibe.py sdk lua-ui`, and `python3 scripts/vibe.py sdk lua-examples` before guessing APIs.
3. **Write clean, responsive Pocket Lua 5.4.9 code (`lua/main.lua`)**:
   - **Project structure**: `app.json` (Manifest v4 with `"runtime": "lua"`, `"surface": "portrait"` for D1001 full-screen or `"square"` for 480×480 XIAO Pocket compat) + `lua/main.lua` (and optional helper modules `lua/<name>.lua` loaded via `require('<name>')`).
   - **Entry point**: Return `cc.app({ on_start, on_input, on_timer, on_event, on_suspend, on_resume, on_stop, render, refresh_hint })` using `local cc = require('codecraft')` and `local ui = require('codecraft.ui')`.
   - **Responsive layout**: Always read `cc.surface.width` and `cc.surface.height` inside `render()` and `on_input(event)` so your UI and `ui.canvas(w, h)` look sharp on both D1001 (`800×1280`) and XIAO Pocket (`480×480`), and survive live toggling between `480×480 Compat` and `Full 800×1280` on D1001.
   - **Rich UI & 2D graphics**:
     - Combine declarative flex widgets (`ui.column`, `ui.row`, `ui.stack`, `ui.text`, `ui.gauge`, `ui.space`, `ui.expand`, `.fill()`, `.fixed(px)`, `.weight(w)`) with `ui.canvas(w, h)` (`rect`, `line`, `text`, `sprite`, `ui.rgb(r, g, b)`).
     - Use `ui.hit_test({ x, y, width, height }, event.x, event.y)` for custom touch buttons inside canvases; remember `event.input_kind == 1` is tap `(event.x, event.y)` and `event.input_kind == 2` is pointer/swipe (`event.code`: `0`=down/move, `1`=left, `2`=right, `3`=up, `4`=down).
   - **Peripherals (`pocket.*`)**:
     - Declare used capabilities in `app.json` (`display.surface@1`, `input.gestures@1`, `imu.sample@1`, `audio.playback@1`, `storage.kv@1`, `power.status@1`, `clock@1`).
     - When calling async `pocket.*` APIs (`pocket.imu`, `pocket.audio`, `pocket.storage`, etc.), wire `on_event = function(event) require('pocket._rpc').dispatch(event) end` so replies invoke callbacks.
   - **Hard Sandbox & D1001 Constraints**:
     - No `io`, `os.execute`, `debug`, `package.loadlib`, or raw sockets.
     - Always call `cc.invalidate()` whenever state changes; never rely on implicit per-frame polling.
     - Keep `render()` fast and pure; keep encoded CCUI payload `<= 49152` bytes and canvas draw commands `< 768`.
     - Avoid infinite or heavy loops in `on_start`/`on_timer`/`render` (sandbox enforces instruction budget & 1500 ms timeout per call).
     - On D1001 `portrait` mode (`800×1280`), firmware reserves top `64px` and bottom `96px` safe insets around the CCUI root so apps do not clash with system swipe gestures; avoid putting key touch targets in the bottom-right `480x480` mode toggle pill (`x=620..780, y=1128..1184`).
4. **Pack, hot-reload, and visually inspect**:
   - Run `python3 scripts/vibe.py preview workspace-apps/<app-name> --board reterminal-d1001 --out build/preview.png --open`.
   - **Inspect `build/preview.png` directly** for blank screens, clipped text, overlapping widgets, weak contrast, or misaligned canvas elements.
5. **Verify interactions & multi-board fit**:
   - Exercise taps, swipes, timers, and IMU with `python3 scripts/vibe.py interact --ops '...' --out build/after-interact.png` and inspect the screenshot.
   - If targeting XIAO Pocket as well, verify with `python3 scripts/vibe.py board xiao-pocket --out build/board-pocket.png`.
   - Check `python3 scripts/vibe.py logs` to confirm zero Lua runtime errors.
6. **Hand off cleanly (never auto-flash)**:
   - Retain the packaged `.ccapp` artifact at `workspace-apps/<app-name>/build/<app-name>.ccapp` (auto-saved by `vibe.py preview`).
   - Share the `.ccapp` path, `lua/main.lua` path, live simulator URL (`http://127.0.0.1:4178`), test summary, and any unverified physical hardware items.
   - If on a remote SSH host, remind the user to forward port `4178` (`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 user@host`) and open `http://127.0.0.1:4178/` in local Chrome/Edge.
   - Ask if the user wants to deploy to real hardware; remind them they can click **Deploy / 部署到真机** right in the browser toolbar for **zero-compile** Web Serial deployment directly to D1001.

---

## Optional Fallback: C++23 Wasm Apps (`--runtime cpp`)

Only follow this section if the user explicitly requests C++23 / WAMR AOT development (e.g., 3D `HostSurface` raster games or boards without Lua runtime):
- Run `python3 scripts/vibe.py setup --cpp` and `python3 scripts/vibe.py init <dir> --runtime cpp`.
- Read `python3 scripts/vibe.py sdk overview` / `scene` / `ui` / `direct_surface`.
- Enforce C++23 Guest constraints: no ESP-IDF/LVGL/threads/exceptions/RTTI/WASI syscalls; compile with `-mno-reference-types -mno-call-indirect-overlong -mno-simd128`; keep continuous compute well under hardware 1000 ms watchdog (`watchdogPeakMs < 50 ms` on desktop); guard every `RasterDrawList` rect/alpha `> 0`; never pass empty `""` to `CreateLabel`/`SetText`; keep controls inside `app.graphics().info()` safe insets; persist `<project-dir>/build/<app-name>.mpxsim`.
