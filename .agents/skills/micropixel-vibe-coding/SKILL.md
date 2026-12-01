---
name: micropixel-vibe-coding
description: Create, iteratively preview, visually verify, and prepare MicroPixel C++23 WebAssembly apps using the zero-config MicroPixel Web Simulator (`scripts/vibe.py` CLI or optional `server/vibe_mcp.py` MCP server) with auto hot-reload, screenshots, input injection, multi-board checks, and one-click browser Web Serial flashing.
---

# MicroPixel Vibe Coding Skill

Use this skill whenever a user wants to create, edit, debug, or polish a MicroPixel app (Seeed reTerminal D1001, Metalio-Claw4, M5Stack Tab5, KSDIY P4C5, ESP-Mosaico, SenseCAP Watcher, ESP32-S3-BOX-3, etc.) without needing physical hardware during development.

## Tooling Modes (Zero-Config CLI First, Auto-Discovered MCP Included)

- **Default (works immediately in any agent session with zero setup)**: use `python3 scripts/vibe.py <command>`:
  - `setup` — auto-prepares Node build, official MicroPixel Guest SDK, and WASI-SDK 33 (no local `wamrc` required)
  - `sdk [overview|scene|ui|direct_surface|input|audio|sensors|storage|boards|examples]` — read authoritative SDK docs/headers
  - `init <dir> --app-id <id> --title "<Title>"` — scaffold canonical `app.json` + `src/main.cpp`
  - `preview <dir> --board <board> --out <png> --open` — incrementally compile `.mpxsim`, auto-start `sim_bridge.py --watch`, hot-reload the live browser tab, and save a PNG screenshot (falls back to headless rendering automatically if no browser tab is open yet)
  - `interact --ops '<json>' --out <png>` — inject `tap`, `swipe`, `key`, `imu`, `wait` and save the resulting screenshot
  - `board <board-id> --out <png>` — switch board live and capture a screenshot
  - `screenshot --out <png>` / `logs` — capture frame or read logs/panic diagnostics
- **Project-level MCP mode**: `.mcp.json`, `.cursor/mcp.json`, and `.codex/config.toml` pre-register `micropixel-sim` (`server/vibe_mcp.py`). If those MCP tools are active in your session, you may call `micropixel_*` directly (which return inline PNG images).

## Seamless Vibe Coding Loop

Always execute this loop autonomously—never ask the user to manually compile, drag-and-drop `.mpxsim` files, or refresh the browser:

1. **Clarify requirements briefly & bootstrap**:
   - Ask what app/game the user wants and target board (default `reterminal-d1001`) if not yet stated.
   - Run `python3 scripts/vibe.py setup` once so the SDK, WASI-SDK, and simulator build are ready.
2. **Ground yourself in the SDK**:
   - Read `python3 scripts/vibe.py sdk overview` / `boards` / relevant topic headers before guessing APIs.
3. **Write original, compliant C++23 Guest code**:
   - **Hard Guest constraints**:
     - No ESP-IDF, LVGL, board headers, `<thread>`, `<mutex>`, exceptions, RTTI, or WASI syscalls.
     - Single-threaded event loop via `app.Run(...)`. Keep handlers non-blocking (3000 ms Watchdog kills infinite loops).
     - Use `Scene` + `ui::FlexContainer` / `ui::TextButton` / `ui::Label` for UI and 2D apps; use `HostSurface` + `RasterDrawList` for full-screen 2.5D/3D raster games.
     - Always query `const auto info = app.graphics().info();` at runtime and keep interactive controls inside `safe_inset_left/right/top/bottom` so rounded/circular screens (Mosaico `24px`, Watcher `60px`) never clip content.
     - Handle `kResourceExhausted` from `ui::FlexContainer` / `GridContainer` gracefully by falling back to shorter labels or tighter spacing.
     - Reuse SDK helpers (`math.hpp`, `XorShift32`, `CyclicPool`, `FixedString`, `ToneSequencer`, `TiltFilter`, `KVStore`) instead of duplicating them.
     - For Chinese UI, verify font glyph coverage in actual rendered screenshots.
4. **Build, hot-reload, and visually inspect**:
   - Run `preview` (or `micropixel_build_and_preview`). If compilation fails, fix the C++ error and retry automatically.
   - **Inspect the PNG screenshot directly** for blank screens, clipped text, overlapping widgets, weak contrast, or safe-inset violations.
5. **Verify interactions & responsive layouts**:
   - Exercise buttons, navigation, and gameplay with `interact` (`tap`/`swipe`/`key`/`imu`/`wait`) and inspect the post-interaction screenshot.
   - Check multi-board layouts with `board` if targeting more than one screen shape.
   - Inspect `logs` to confirm zero panics or ABI errors.
6. **Hand off cleanly (never auto-flash)**:
   - Share the `.mpxsim` path, live simulator URL (`http://127.0.0.1:4178`), test summary, and unverified hardware items.
   - If the session is running on a remote SSH host, remind the user to forward port `4178` locally (`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 user@host`) and open `http://127.0.0.1:4178/` in their local Chrome/Edge so both live preview and local USB Web Serial flashing work cleanly.
   - Ask if the user wants to flash to real hardware; remind them that for RISC-V boards (D1001 / Claw4 / Tab5 / P4C5 / Mosaico) they can click **Deploy / 部署到真机** right in the browser toolbar for zero-server in-browser `wamrc-riscv32.wasm` AOT compilation + Web Serial flashing.
