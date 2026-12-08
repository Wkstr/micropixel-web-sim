# MicroPixel Web Simulator — Agent Guide (Lua-First Zero-Compile Vibe Coding)

This repository provides a browser & headless simulator with a **zero-compile Pocket Lua 5.4.9 runtime (`artifacts/pocket-lua.wasm`)** (compatible with both **Seeed reTerminal D1001 800×1280** and **Seeed XIAO Pocket 480×480**) plus optional legacy C++23 Wasm support.

**Default rule**: Build all Vibe Coding apps and games in **pure Lua 5.4.9 (`lua/main.lua` → `.ccapp`) with zero compilation**—no C++, no WASI-SDK, no `clang`, no `wamrc`, and no ESP-IDF required. Only fall back to C++23 Wasm (`--runtime cpp`) if the user explicitly asks for C++ or custom low-level raster shaders.

Read `.agents/skills/micropixel-vibe-coding/SKILL.md` for full Lua SDK rules and the visual verification loop. All operations run through `python3 scripts/vibe.py` so any AI coding agent (`pi`, Claude Code, Cursor, Codex, Antigravity, OpenCode, etc.) works identically in a single session with zero MCP setup.

## Default Vibe Coding Workflow (Zero-Compile Lua CLI)

When a user asks you to build a MicroPixel / XIAO Pocket app using this repository:

1. **Clarify the idea first (briefly)**:
   - Check whether `workspace-apps/` already contains existing apps. If so, ask whether the user wants to create a new app/game or update an existing one (preserving other apps untouched); otherwise ask what app/game they want to build, plus which board they target (default: `reterminal-d1001`, 800×1280 portrait; also supports `xiao-pocket`, 480×480 square). Only ask about genuinely ambiguous requirements; decide sensible defaults for the rest.
2. **Preserve existing changes & verify zero-compile environment**:
   - Check `git status --short` and never overwrite unrelated uncommitted work.
   - Run `python3 scripts/vibe.py setup`. This verifies the Web Simulator build and bundled `artifacts/pocket-lua.wasm` + `artifacts/pocket-codecraft-sdk.json` in seconds with **zero compiler downloads** (no WASI-SDK, no `wamrc`, no ESP-IDF).
3. **Read authoritative Lua SDK references before coding**:
   - Run `python3 scripts/vibe.py sdk lua`, `python3 scripts/vibe.py sdk lua-ui`, `python3 scripts/vibe.py sdk lua-examples`, and `python3 scripts/vibe.py sdk boards` before writing code so you use exact `codecraft`, `codecraft.ui`, and `pocket.*` APIs.
4. **Create the zero-compile Lua app cleanly**:
   - Scaffold inside `workspace-apps/<app-name>` (gitignored by default, or on a new branch if the user wants it committed):
     ```bash
     python3 scripts/vibe.py init workspace-apps/<app-name> --app-id local.<app_name> --title "<Title>" --surface portrait
     ```
     (Use `--surface portrait` for native D1001 800×1280 full-screen apps, or `--surface square` for XIAO Pocket 480×480 square apps that run with D1001's 480×480 compat frame + tactile D-Pad + live `FULL 800x1280` toggle.)
   - Design original UI, visual polish, and gameplay rather than copying demos verbatim.
   - Obey Pocket Lua 5.4.9 sandbox & UI rules:
     - Entry point `lua/main.lua` returns `cc.app({ on_start, on_input, on_timer, on_event, render, refresh_hint })`.
     - Read `cc.surface.width` and `cc.surface.height` at runtime so layouts and `ui.canvas(w, h)` adapt cleanly across D1001 (`800×1280`) and XIAO Pocket (`480×480`).
     - Use `codecraft.ui` (`ui.column`, `ui.row`, `ui.stack`, `ui.text`, `ui.gauge`, `ui.canvas`, `ui.rgb`, `ui.button`, `ui.hit_test`) and `pocket.*` (`pocket.input`, `pocket.imu`, `pocket.audio`, `pocket.storage`, `pocket._rpc`).
     - Keep `render()` fast and pure; keep encoded CCUI payload `<= 49152` bytes and canvas commands `< 768`; no `io`, `os.execute`, `debug`, or raw sockets.
     - Always call `cc.invalidate()` after state changes in `on_input` / `on_timer` / async callbacks.
     - On D1001 `portrait` mode, firmware automatically keeps top `64px` and bottom `96px` safe insets for MicroPixel's system gestures; keep critical touch controls clear of the bottom-right `480x480` toggle pill (`x=620..780, y=1128..1184`).
5. **Pack (zero-compile), hot-reload, visually inspect, and test interactions**:
   - Run:
     ```bash
     python3 scripts/vibe.py preview workspace-apps/<app-name> --board reterminal-d1001 --out build/preview.png --open
     ```
     This packs `lua/**/*.lua` + `app.json` into a `.ccapp` package in a few milliseconds (no compilation), hot-reloads the live browser tab, and captures `build/preview.png` (or renders headlessly via `pocket-lua.wasm` if no browser tab is open yet).
   - **Always inspect `build/preview.png` directly** (using your image/file reader) to verify typography, layout spacing, contrast, and margins.
   - Test real user flows with `python3 scripts/vibe.py interact --ops '[{"type":"tap","x":400,"y":640},{"type":"wait","ms":200}]' --out build/after-tap.png` and inspect `build/after-tap.png`.
   - If targeting both D1001 and XIAO Pocket, verify layout on both boards with `python3 scripts/vibe.py board xiao-pocket --out build/board-pocket.png`.
   - Check `python3 scripts/vibe.py logs` for Lua runtime errors and fix iteratively until clean.
6. **Deliver & ask before flashing**:
   - **Always retain the packaged `.ccapp` artifact** at `workspace-apps/<app-name>/build/<app-name>.ccapp` (automatically persisted by `vibe.py preview`) and never delete build artifacts on completion.
   - Report the persisted `.ccapp` path, `lua/main.lua` source path, live browser preview URL (`http://127.0.0.1:4178`), verified behaviors/screenshots, and any unverified physical hardware items (e.g., speaker loudness, physical IMU feel).
   - **Remote SSH preview & flashing**: if running on a remote SSH server, remind the user to forward port `4178` locally (`ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 user@host`) and open `http://127.0.0.1:4178/` in their local Chrome/Edge.
   - Ask whether the user wants to deploy to real hardware; never flash without confirmation. On D1001 (with dual-engine MicroPixel firmware), clicking **Deploy / 部署到真机** in the browser toolbar wraps `app.lua.bundle` (`CCLP`) directly into a zero-compile `MPXBNDL` and transfers it over Web Serial in < 1 second—**no `wamrc` or compilation step at all**.

## Optional Fallback: Legacy C++23 Wasm Apps
Only if the user explicitly requests a C++23 / WAMR AOT app (e.g., for custom 3D DirectSurface rasterizers or Xtensa boards without Lua):
- Run `python3 scripts/vibe.py setup --cpp` and `python3 scripts/vibe.py init <dir> --runtime cpp`.
- Read `python3 scripts/vibe.py sdk overview` and follow the C++23 Guest constraints in `.agents/skills/micropixel-vibe-coding/SKILL.md`.
