# MicroPixel Web Simulator

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml)
[![Deploy to GitHub Pages](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Run [MicroPixel](https://micropixel.ai) Guest WebAssembly apps (ABI 2.0) directly in the browser or headless in Node.js — no physical ESP32 board, ESP-IDF, or `wamrc` required.

**Live Demo:** https://wkstr.github.io/micropixel-web-sim/

## One-Sentence AI Vibe Coding Prompt (Zero Setup)

No physical board, no local `wamrc`, and no manual MCP setup required—paste this prompt into **Claude Code / Cursor / Codex / Antigravity**:

```text
Clone the full repository: https://github.com/Wkstr/micropixel-web-sim . Based on this project, first ask me what MicroPixel app or game I want to build and which target board to design for (default: reTerminal D1001).
Read AGENTS.md and skills/micropixel-vibe-coding/SKILL.md first, then run `python3 scripts/vibe.py setup` to automatically prepare the MicroPixel Guest SDK, WASI-SDK, and simulator build (no local wamrc needed).
Preserve existing changes and create the new app under `workspace-apps/`. Design original UI and interactions using the MicroPixel C++23 SDK rather than copying demos; respect display safe insets and verify CJK font coverage for Chinese UI. Ask only when key requirements are ambiguous, and complete the rest autonomously.
Use `python3 scripts/vibe.py preview` (plus `interact` and `board`) to hot-reload, inspect screenshots visually, and fix layout or logic issues. Deliver the working `.mpxsim` and local preview URL, report test results and unverified hardware items, and ask before flashing—never flash without confirmation (RISC-V boards can be flashed with one click via the browser toolbar's Deploy button).
```

## Highlights

- **Native Guest Wasm execution**: Runs MicroPixel `.wasm` / `.mpxsim` apps inside an isolated Web Worker (`SharedArrayBuffer` + `Atomics.wait` primary path, with `coi-serviceworker.js` and automatic WebAssembly JSPI fallback) with a 3000 ms Watchdog kill switch.
- **Real LVGL 9.6 D1001 System UI**: `artifacts/micropixel-sysui.wasm` runs MicroPixel's actual `portrait_800x1280` `SquareSystemUi` (3-column App Hall, pull-down Control Center, System Settings, 3 themes, 5-locale i18n, and Suspend-to-Hall with live frozen app thumbnails and instant resume).
- **Pixel- and sample-accurate core**: Uses `artifacts/micropixel-core.wasm` compiled directly from MicroPixel's C++23 `GuestScene`, `AppSurfaceCompositor`, `SoftwarePixelCompositor`, all 10 DirectSurface `raster_kernels`, font rasterizer, and 4-waveform `AudioMixer`.
- **D1001 hardware fidelity & virtual peripherals**: Interactive LSM6DS3TR-C 6-axis IMU tilt pad (plus Figure-8 preset and CSV/JSON trajectory playback), Suspend/Resume with frozen monotonic clock, GPIO/Battery/Haptics/Gamepad controls, PNG screenshot, 60 FPS video recording, IndexedDB KV persistence (`runtime_nvs` quotas), and an on-demand DevTools drawer (Console, ABI Trace, FPS/dirty-rect heatmap, Quotas).
- **Deterministic headless CI**: Run scripted scenarios and SHA-256 golden-frame checks for all 9 built-in apps in Node.js via `@micropixel/cli-headless`.

## Supported Boards

| Board ID | Device | MCU | Display | Shape / Safe Inset | Key Peripherals |
|---|---|---|---|---|---|
| `reterminal-d1001` *(default)* | Seeed reTerminal D1001 | ESP32-P4 | 800×1280 (RGB565) | Rect, SVG bezel | 3-pt touch, LSM6DS3TR-C 6-axis IMU, ES8311 audio, battery, power key |
| `metalio-claw4` | Metalio-Claw4 | ESP32-P4 | 720×720 (BGR888) | Square | 5-pt touch, Accel+Mag, Haptics, Battery, GPIO |
| `m5stack-tab5` | M5Stack Tab5 | ESP32-P4 | 720×1280 (RGB565) | Portrait | 5-pt touch, 6-axis IMU, Battery, 20× GPIO |
| `ksdiy-p4c5` / `ksdiy-p4c5-landscape` | KSDIY ESP32-P4C5 | ESP32-P4 | 480×800 / 800×480 | Portrait / Landscape | Touch, 6-axis IMU, Battery |
| `esp-mosaico` | ESP-Mosaico | ESP32-S31 | 480×480 (RGB565) | Rounded (24 px inset) | 5-pt touch, 6-axis IMU+Mag, Haptics, Battery, GPIO |
| `sensecap-watcher` | SenseCAP Watcher | ESP32-S3 | 412×412 (RGB565) | Circle (60 px inset) | Touch, Rotary Knob + Press, Battery |
| `esp-box-3` | ESP32-S3-BOX-3 | ESP32-S3 | 320×240 (RGB565 BE) | Landscape | Touch, 6-axis IMU, 12× GPIO |
| `szpi-esp32s3` | LCKFB SZPI | ESP32-S3 | 320×240 (RGB565 BE) | Landscape | Touch, 6-axis IMU, 2× GPIO |
| `m5stack-cores3` | M5Stack CoreS3 | ESP32-S3 | 320×240 (RGB565 BE) | Landscape | Touch, 6-axis IMU, Battery |
| `null` | Headless Gate | ESP32-P4 | None | Headless | All optional peripherals unavailable |

## Usage

Open the [live simulator](https://wkstr.github.io/micropixel-web-sim/) and pick any of the 9 prebuilt apps from **Built-in Apps** (`blocks`, `snake`, `jump-jump`, `maze-evil`, `tomb-explorer`, `gravity-balls`, `tilt`, `sdk-demo`, `chinese-demo`), switch device languages via **Settings → Language** (which downloads and installs the real official Noto `MPXBNDL` component language packs into persistent storage, matching hardware), or drag and drop a local `.wasm`, `.mpxsim`, or `.bundle.bin` / `.ttf` font pack onto the stage.

### Keyboard Controls

| Key | MicroPixel Action |
|---|---|
| `Arrow Keys` | Up / Down / Left / Right |
| `Enter` / `Space` | Confirm |
| `Esc` / `Backspace` | Back |
| `M` | Menu |
| `Z` / `X` / `A` / `S` | Gamepad South / East / West / North |

Standard USB/Bluetooth gamepads are also supported via the browser Gamepad API.

### URL Parameters

- `?board=<board-id>` — select initial board profile (e.g. `?board=sensecap-watcher`)
- `?app=<app-id>` — auto-launch a built-in app (e.g. `?app=snake`)
- `?embed=1` — compact embed mode for `<iframe>` integration

## Local Development

Requires Node.js >= 22 and pnpm 10+.

```bash
pnpm install
pnpm run build
pnpm run serve
# Open http://127.0.0.1:4178
```

For frontend hot module replacement:

```bash
pnpm run dev
```

## AI Vibe Coding (Claude Code / Cursor / Codex / Antigravity)

Connect local AI coding agents directly to the simulator for a hardware-free loop (**prompt → incremental `.mpxsim` build & browser auto hot-reload → inline screenshot & interaction self-check → one-click browser Web Serial flashing**), with no local `wamrc` required:

1. **Register the zero-dependency Stdio MCP Server** (`server/vibe_mcp.py`):
   - **Claude Code**:
     ```bash
     claude mcp add micropixel-sim -- python3 /abs/path/to/micropixel-web-sim/server/vibe_mcp.py
     ```
   - **Cursor** (`.cursor/mcp.json`) / **Antigravity** (`mcp_config.json`):
     ```json
     {
       "mcpServers": {
         "micropixel-sim": {
           "command": "python3",
           "args": ["/abs/path/to/micropixel-web-sim/server/vibe_mcp.py"]
         }
       }
     }
     ```
   - **Codex** (`~/.codex/config.toml`):
     ```toml
     [mcp_servers.micropixel-sim]
     command = "python3"
     args = ["/abs/path/to/micropixel-web-sim/server/vibe_mcp.py"]
     ```
2. **Load the Skill**: Install [skills/micropixel-vibe-coding/SKILL.md](skills/micropixel-vibe-coding/SKILL.md) into your AI tool's skills folder.
3. **Manual Watch Mode (optional)**:
   ```bash
   python3 server/sim_bridge.py --project /path/to/my-app --watch --open
   ```
   When happy with the preview, click **Deploy** in the simulator toolbar to lazily load `wamrc-riscv32.wasm` in-browser (cached in Cache Storage) and flash directly over Web Serial to RISC-V hardware (D1001 / Claw4 / Tab5 / P4C5 / Mosaico).
4. **Remote SSH Preview & Web Serial Flashing**: If running the agent/simulator on a remote SSH server, forward port `4178` from your local computer:
   ```bash
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 USER@HOST
   ```
   Then open `http://127.0.0.1:4178/` in your local Chrome / Edge for both live preview and local USB Web Serial flashing (project-level `.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`, `CLAUDE.md`, and `.agents/skills/` are pre-wired in the repo).

### Tests

```bash
pnpm run test                              # Vitest unit tests (@micropixel/sim-core)
pnpm run test:apps                         # Headless smoke tests for all 9 built-in apps
python3 -m unittest tests/test_web_sim.py  # Packaging & local COOP/COEP bridge tests
```

## Syncing with Upstream MicroPixel

This repository bundles prebuilt `artifacts/micropixel-core.wasm` and built-in `.mpxsim` packages so static builds and CI do not require WASI-SDK or ESP-IDF.

To resync ABI bindings, board profiles, `micropixel-core.wasm`, and sample apps from a local `micropixel` checkout (requires WASI-SDK):

```bash
MICROPIXEL_ROOT=../micropixel pnpm run sync:upstream
pnpm run build && pnpm run test && pnpm run test:apps
```

To also build and run all 23 upstream ABI conformance tests:

```bash
MICROPIXEL_ROOT=../micropixel pnpm run sync:conformance
pnpm run test:conformance
```

## Project Layout

```text
├── apps/web/                 # Browser SPA (Vite, Web Worker, AudioWorklet, board skins)
├── packages/sim-core/        # Isomorphic ABI 2.0 host runtime (Browser + Node.js)
├── packages/cli-headless/    # Deterministic Node.js scenario & conformance runner
├── artifacts/                # Prebuilt micropixel-core.wasm, micropixel-sysui.wasm, official Noto language packs, and 9 .mpxsim apps
├── core/                     # C++23 core_exports.cpp, shims, and WASI-SDK build scripts
├── sysui/                    # D1001 LVGL 9.6 SquareSystemUi WASI-SDK shims & reactor build script
├── scripts/                  # Upstream sync & ABI/board profile generators
├── server/                   # Local COOP/COEP HTTP server and CLI control bridge
└── tests/                    # Python packaging and HTTP bridge tests
```

## License

Licensed under [Apache-2.0](LICENSE).
