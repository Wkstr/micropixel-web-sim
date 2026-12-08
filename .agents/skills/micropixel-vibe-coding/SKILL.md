---
name: micropixel-vibe-coding
description: Create, iteratively preview, visually verify, and prepare MicroPixel C++23 WebAssembly apps using the zero-config MicroPixel Web Simulator (`scripts/vibe.py`) with auto hot-reload, screenshots, input injection, multi-board checks, and one-click browser Web Serial flashing.
---

# MicroPixel Vibe Coding Skill

Use this skill whenever a user wants to create, edit, debug, or polish a MicroPixel app (Seeed reTerminal D1001, Metalio-Claw4, M5Stack Tab5, KSDIY P4C5, ESP-Mosaico, SenseCAP Watcher, ESP32-S3-BOX-3, etc.) without needing physical hardware during development.

## Zero-Config CLI Commands (`python3 scripts/vibe.py`)

Works identically in every AI coding agent (`pi`, Claude Code, Cursor, Codex, Antigravity, OpenCode, etc.) with zero MCP setup:

- `python3 scripts/vibe.py setup` — auto-prepares Node build, official MicroPixel Guest SDK, and WASI-SDK 33 (no local `wamrc` or ESP-IDF required)
- `python3 scripts/vibe.py sdk [overview|scene|ui|direct_surface|input|audio|sensors|storage|boards|examples]` — read authoritative SDK docs/headers
- `python3 scripts/vibe.py init <dir> --app-id <id> --title "<Title>"` — scaffold canonical `app.json` + `src/main.cpp`
- `python3 scripts/vibe.py preview <dir> --board <board> --out <png> --open` — incrementally compile `.mpxsim`, auto-start `sim_bridge.py --watch`, hot-reload the live browser tab, and save a PNG screenshot (falls back to headless rendering automatically if no browser tab is open yet)
- `python3 scripts/vibe.py interact --ops '<json>' --out <png>` — inject `tap`, `swipe`, `key`, `imu`, `wait` and save the resulting screenshot
- `python3 scripts/vibe.py board <board-id> --out <png>` — switch board live and capture a screenshot
- `python3 scripts/vibe.py screenshot --out <png>` / `logs` — capture frame or read logs/panic diagnostics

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
     - **WAMR AOT `ref-types` compatibility (`-mno-call-indirect-overlong`)**: WASI-SDK 33 (LLVM 22) enables `+call-indirect-overlong` by default even under `-mno-reference-types`, encoding `call_indirect` table indices as 5-byte LEB128 that runs in the simulator but fails `wamrc` / browser `wamrc-riscv32 --disable-ref-types` with `Error: ref-types instruction was found`. `sim_bridge.py` / `vibe.py` and `tools/micropixel` inject `-mno-call-indirect-overlong` automatically; **any custom build script** (e.g., C/C++ game ports) MUST compile with `-mno-reference-types -mno-call-indirect-overlong -mno-simd128`. Prefer direct calls, templates, or `switch` dispatch in hot loops for speed.
     - Single-threaded event loop via `app.Run(...)`. Keep handlers and startup non-blocking: **real ESP32-P4/S3 firmware enforces a 1000 ms continuous-compute Watchdog** (the desktop simulator allows 3000 ms and runs ~15–30× faster than an MCU). Avoid heavy per-pixel trig/spline baking loops on startup, check `watchdogPeakMs` in `vibe.py logs` / `preview` (desktop peaks > 50 ms risk `run/watchdog_timeout` on hardware), and insert Host ABI checkpoints (e.g., `app.clock().Now()`) between long initialization stages to reset the hardware watchdog timer.
     - Use `Scene` + `ui::FlexContainer` / `ui::TextButton` / `ui::Label` for UI and 2D apps; use `HostSurface` + `RasterDrawList` for full-screen 2.5D/3D raster games.
     - For `HostSurface` apps, drive frames with `app.timers().Every(...)` inside `app.Run(...)` (tracking `frame_pending` + `Event::ReleasedFrom(surface)`) instead of busy-looping on `AcquireFree`, so browser preview, real-hardware power usage, and headless `ScenarioDriver` virtual time all advance reliably. Always map touch input with `surface.ToBuffer(touch.position())` (especially when `upscale > 1`).
     - Never pass `width <= 0`, `height <= 0`, `alpha == 0`, or out-of-`int16_t` coordinates to `RasterDrawList::FillRect` / `Sprite` / `AdditiveSprite` / `Image`: the runtime rejects the entire draw list with `INVALID_ARGUMENT` and makes `HostSurface::Update(...)` fail (common trap: decaying animation sizes like `int(timer * height)` truncating to `0` on the final frame). Guard every dynamic rect/radius with `> 0`.
     - Always query `const auto info = app.graphics().info();` at runtime and keep interactive controls inside `safe_inset_left/right/top/bottom` so rounded/circular screens (Mosaico `24px`, Watcher `60px`) never clip content.
     - Handle `kResourceExhausted` from `ui::FlexContainer` / `GridContainer` gracefully by falling back to shorter labels or tighter spacing.
     - Never pass an empty string `""` to `CreateLabel` or `SetText` (even on hidden nodes or hidden containers): the Host validates the entire scene tree and rejects `text_length == 0` with `INVALID_ARGUMENT`, which makes `renderer.Present(scene)` fail and leaves the screen black. Use a non-empty placeholder (e.g. `" "` or `"-"`) plus `SetVisible(false)` instead, and always check/log `renderer.Present(scene)` errors.
     - Reuse SDK helpers (`math.hpp`, `XorShift32`, `CyclicPool`, `FixedString`, `ToneSequencer`, `TiltFilter`, `KVStore`) instead of duplicating them.
     - For Chinese UI, verify font glyph coverage in actual rendered screenshots.
4. **Build, hot-reload, and visually inspect**:
   - Run `python3 scripts/vibe.py preview <dir> --board <board> --out build/preview.png --open`. If compilation fails, fix the C++ error and retry automatically.
   - **Inspect the PNG screenshot directly** for blank screens, clipped text, overlapping widgets, weak contrast, or safe-inset violations.
5. **Verify interactions & responsive layouts**:
   - Exercise buttons, navigation, and gameplay with `interact` (`tap`/`swipe`/`key`/`imu`/`wait`) and inspect the post-interaction screenshot.
   - Check multi-board layouts with `board` if targeting more than one screen shape.
   - Inspect `logs` to confirm zero panics or ABI errors.
6. **Hand off cleanly (never auto-flash)**:
   - **Always retain the built `.mpxsim` artifact**: ensure the final compiled package is persisted at `<project-dir>/build/<app-name>.mpxsim` (e.g., `workspace-apps/<app-name>/build/<app-name>.mpxsim` — copy it from `build/live/<slug>/<app-name>.mpxsim` if `vibe.py preview` wrote it there, or build directly to that path via `sim_bridge.build_project_to_mpxsim(..., output_path=...)`), and never delete or clean up build artifacts on completion so the user can directly drag-and-drop or flash the app later.
   - Share the persisted `<project-dir>/build/<app-name>.mpxsim` path, live simulator URL (`http://127.0.0.1:4178`), test summary, and unverified hardware items.
   - If the session is running on a remote SSH host, remind the user to forward port `4178` locally (`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 user@host`) and open `http://127.0.0.1:4178/` in their local Chrome/Edge so both live preview and local USB Web Serial flashing work cleanly.
   - Ask if the user wants to flash to real hardware; remind them that for RISC-V boards (D1001 / Claw4 / Tab5 / P4C5 / Mosaico) they can click **Deploy / 部署到真机** right in the browser toolbar for zero-server in-browser `wamrc-riscv32.wasm` AOT compilation + Web Serial flashing.
