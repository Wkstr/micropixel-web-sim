---
name: micropixel-vibe-coding
description: Create, iteratively preview, visually verify, and prepare MicroPixel C++23 WebAssembly apps using the live MicroPixel Web Simulator MCP server (auto hot-reload, inline screenshots, input injection, multi-board checks, and one-click browser Web Serial flashing).
---

# MicroPixel Vibe Coding Skill

Use this skill whenever the user wants to create, edit, debug, or polish a MicroPixel app (for Seeed reTerminal D1001, Metalio-Claw4, M5Stack Tab5, KSDIY P4C5, ESP-Mosaico, SenseCAP Watcher, ESP32-S3-BOX-3, etc.) without needing a physical board plugged in during development.

## Seamless Vibe Coding Loop

Always execute this tight feedback loop automatically—never ask the user to manually compile, drag-and-drop `.mpxsim` files, or refresh the browser:

1. **Ground yourself in the SDK first (if needed)**:
   - Call `micropixel_sdk_reference` with `topic` (`overview`, `scene`, `ui`, `direct_surface`, `input`, `audio`, `sensors`, `storage`, `boards`, `examples`) before guessing headers or method names.
2. **Scaffold or locate the project**:
   - For a new app, call `micropixel_init_app` with `directory`, `appId`, and `title`.
   - For an existing app, inspect `app.json` and `src/main.cpp`.
3. **Implement clean, restricted C++23 Guest code**:
   - **Hard Guest constraints**:
     - No ESP-IDF, LVGL, board headers, `<thread>`, `<mutex>`, exceptions, RTTI, or WASI syscalls.
     - Single-threaded event loop via `app.Run(...)`. Keep event handlers non-blocking (3000 ms Watchdog kills infinite loops).
     - Use `Scene` + `ui::FlexContainer` / `ui::TextButton` / `ui::Label` for UI and 2D apps; use `HostSurface` + `RasterDrawList` for full-screen 2.5D/3D raster games.
     - Always query `const auto info = app.graphics().info();` at runtime and lay out interactive UI inside the safe area (`safe_inset_left/right/top/bottom`) so rounded/circular screens (Mosaico `24px`, Watcher `60px`) never clip content.
     - Check `ui::FlexContainer` return codes (`kResourceExhausted` if text/items exceed bounds) and fall back to shorter labels or smaller spacing cleanly.
     - Use SDK helpers (`math.hpp`, `XorShift32`, `CyclicPool`, `FixedString`, `ToneSequencer`, `TiltFilter`, `KVStore`) instead of hand-rolling duplicates.
4. **Build, hot-reload, and visually inspect**:
   - Call `micropixel_build_and_preview` with `projectDir` (and target `board`, default `reterminal-d1001`).
   - If compilation fails, read the exact C++ compiler error returned in JSON, fix the code, and call `micropixel_build_and_preview` again until it compiles cleanly.
   - **Inspect the returned PNG screenshot carefully**:
     - Check for blank/black screens, clipped text, overlapping buttons, poor contrast, or elements outside safe insets.
     - Check `lifecycle` and `lastAppDiagnostic` (must have no panic/watchdog error).
5. **Verify real interactions & responsive layouts**:
   - Call `micropixel_interact` with `tap`, `swipe`, `key`, `imu`, and `wait` operations to verify buttons, navigation, state transitions, and animations—inspect the returned screenshot after interaction!
   - If the app targets multiple boards, call `micropixel_switch_board` (e.g. `metalio-claw4`, `esp-mosaico`, `sensecap-watcher`) and verify screenshots on each layout.
   - If anything looks wrong or crashes, inspect `micropixel_get_logs`, fix the root cause, and re-verify before reporting completion.
6. **Hand off for one-click hardware flashing**:
   - Once the visual and interactive checks pass, summarize what was built/verified, share the live simulator URL (`http://127.0.0.1:4178`), and remind the user they can click **Deploy / 部署到真机** in the browser toolbar to compile RISC-V AOT in-browser (`wamrc-riscv32.wasm`, zero server) and flash directly to USB hardware via Web Serial.
