# MicroPixel Web Simulator — Agent Guide

This repository provides a browser & headless simulator, an in-browser RISC-V AOT compiler (`wamrc-riscv32.wasm`), and a zero-config Vibe Coding toolchain for building **MicroPixel C++23 Guest WebAssembly apps** without requiring physical hardware during development.

Read `.agents/skills/micropixel-vibe-coding/SKILL.md` for full SDK rules and the visual verification loop. All operations run through `python3 scripts/vibe.py` so any AI coding agent (`pi`, Claude Code, Cursor, Codex, Antigravity, OpenCode, etc.) works identically in a single session with zero MCP setup.

## Default Vibe Coding Workflow (Zero-Setup CLI)

When a user asks you to build a MicroPixel app using this repository:

1. **Clarify the idea first (briefly)**:
   - Check whether `workspace-apps/` already contains existing apps. If so, ask whether the user wants to create a new app/game or update an existing one (preserving other apps untouched); otherwise ask what app/game they want to build, plus which board(s) they target (default: `reterminal-d1001`, 800×1280 portrait). Only ask about genuinely ambiguous requirements; decide sensible defaults for the rest.
2. **Preserve existing changes & prepare environment automatically**:
   - Check `git status --short` and never overwrite unrelated uncommitted work.
   - Run `python3 scripts/vibe.py setup`. This automatically checks Node/pnpm, builds the Web Simulator if needed, and downloads + verifies the official MicroPixel Guest SDK and WASI-SDK 33 into `~/.cache/micropixel/` if not already installed. **No local `wamrc` or ESP-IDF is required.**
3. **Read authoritative SDK references before coding**:
   - Run `python3 scripts/vibe.py sdk overview`, `python3 scripts/vibe.py sdk boards`, and topic-specific references (`scene`, `ui`, `direct_surface`, `input`, `audio`, `sensors`, `storage`, `examples`), or inspect `<sdkRoot>/guest/sdk/` and `<sdkRoot>/guest/apps/` returned by `setup`.
4. **Create the app cleanly**:
   - Scaffold inside `workspace-apps/<app-name>` (gitignored by default, or on a new branch if the user wants it committed):
     ```bash
     python3 scripts/vibe.py init workspace-apps/<app-name> --app-id local.<app_name> --title "<Title>"
     ```
   - Design original UI, visual polish, and gameplay rather than copying demos verbatim.
   - Obey MicroPixel Guest boundaries: restricted C++23 only (no ESP-IDF, LVGL, threads, exceptions, RTTI, or WASI syscalls), ensure `wamrc --disable-ref-types` compatibility (**custom build scripts using WASI-SDK 33 / LLVM 22 MUST pass `-mno-reference-types -mno-call-indirect-overlong -mno-simd128`** so `call_indirect` emits 1-byte MVP table indices instead of triggering `Error: ref-types instruction was found`; `vibe.py` / `sim_bridge.py` inject this automatically), single-threaded event loop via `app.Run(...)`, non-blocking startup & handlers (**1000 ms real-hardware continuous-compute Watchdog** vs 3000 ms on desktop simulator — keep desktop `watchdogPeakMs` well under ~50 ms and insert Host ABI calls such as `app.clock().Now()` between heavy init stages), strictly positive rects/alpha in `RasterDrawList`, and layout strictly inside `app.graphics().info()` safe insets (important for Mosaico 24 px rounded corners and Watcher 60 px circular bezel).
   - For Chinese / CJK interfaces: verify font coverage (either rely on the simulator's built-in official Noto `zh-CN` pack via **Settings → Language**, or verify every displayed glyph renders without missing boxes in screenshots).
5. **Build, hot-reload, visually inspect, and test interactions**:
   - Run:
     ```bash
     python3 scripts/vibe.py preview workspace-apps/<app-name> --board reterminal-d1001 --out build/preview.png --open
     ```
   - **Always inspect `build/preview.png` directly** (using your image/file reader) to verify typography, layout spacing, contrast, and safe-area margins.
   - Test real user flows with `python3 scripts/vibe.py interact --ops '[{"type":"tap","x":400,"y":640},{"type":"wait","ms":200}]' --out build/after-tap.png` and inspect `build/after-tap.png`.
   - If targeting multiple boards, check layout on each board with `python3 scripts/vibe.py board <board-id> --out build/board-<board-id>.png`.
   - Check `python3 scripts/vibe.py logs` for runtime errors, ABI warnings, or panics, and fix issues iteratively until clean.
6. **Deliver & ask before flashing**:
   - **Always retain the built `.mpxsim` artifact**: ensure the final compiled package is saved and kept at `<project-dir>/build/<app-name>.mpxsim` (e.g., `workspace-apps/<app-name>/build/<app-name>.mpxsim`, copying from `build/live/<slug>/<app-name>.mpxsim` if `vibe.py preview` wrote it there), and never delete build artifacts on completion.
   - Report the persisted `.mpxsim` path, the live browser preview URL (`http://127.0.0.1:4178`), verified behaviors/screenshots, and any unverified physical hardware items (e.g., speaker loudness, physical IMU feel).
   - **Remote SSH preview & flashing**: if running on a remote SSH server, remind the user to forward the local port (`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 user@host`) and open `http://127.0.0.1:4178/` in their local Chrome/Edge (required for secure-context `SharedArrayBuffer` and local USB Web Serial).
   - Ask whether the user wants to flash to real hardware; never flash without confirmation. For RISC-V boards (D1001 / Claw4 / Tab5 / P4C5 / Mosaico), the user can click **Deploy / 部署到真机** right in the browser toolbar to compile AOT in-browser (`wamrc-riscv32.wasm`) and flash via Web Serial.
