# MicroPixel Web Simulator

[English](README.md) | [简体中文](README.zh-CN.md)

[![CI](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/ci.yml)
[![Deploy to GitHub Pages](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Wkstr/micropixel-web-sim/actions/workflows/deploy-pages.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Run **zero-compile Pocket Lua 5.4.9** (`.lua` / `.ccapp`) and [MicroPixel](https://micropixel.ai) Guest WebAssembly (ABI 2.0) apps directly in the browser or headless in Node.js — no physical ESP32 board, compiler, WASI-SDK, ESP-IDF, or `wamrc` required.

**Live Demo:** https://wkstr.github.io/micropixel-web-sim/

https://github.com/user-attachments/assets/b5e11390-ce47-4538-ad5f-9e965826ea42

## One-Sentence AI Vibe Coding Prompt (Lua-First, Zero Compile)

No physical board, no C++ compiler, no WASI-SDK/`wamrc`, and no manual MCP setup required—paste this prompt into **Claude Code / Cursor / Codex / Antigravity / pi** (works both for first-time setup and subsequent apps):

```text
Use the existing local `micropixel-web-sim` repo if already present (in the current directory or `./micropixel-web-sim`, preserving existing changes), otherwise clone https://github.com/Wkstr/micropixel-web-sim with `--depth 1`. Read its `AGENTS.md` and `.agents/skills/micropixel-vibe-coding/SKILL.md` and follow that Lua-first zero-compile workflow: build apps in pure Pocket Lua 5.4.9 (`lua/main.lua` -> `.ccapp`, no C++ compilation unless I explicitly ask). First check `workspace-apps/` and ask me whether to create a new app/game or update an existing one (plus target board, default: reTerminal D1001), then verify setup, write Lua, pack `.ccapp` with zero compilation, visually verify in the simulator, and ask before flashing.
```

> Already inside the cloned `micropixel-web-sim` directory? You can skip the prompt and simply tell your agent what Lua app to build or edit—it auto-loads `AGENTS.md` and `.agents/skills/micropixel-vibe-coding/SKILL.md`.

## Highlights

- **Zero-compile Pocket Lua 5.4.9 Vibe Coding (Default)**: Bundled `artifacts/pocket-lua.wasm` + `artifacts/pocket-codecraft-sdk.json` run pure Lua apps (`codecraft`, `codecraft.ui`, `pocket.*`) identically on **reTerminal D1001 (800×1280)** and **Seeed XIAO Pocket (480×480)**—pack `.ccapp` in milliseconds with zero C++ toolchain and deploy directly to D1001 over Web Serial without `wamrc`.
- **Native Guest Wasm execution (Optional C++23)**: Runs MicroPixel `.wasm` / `.mpxsim` apps inside an isolated Web Worker (`SharedArrayBuffer` + `Atomics.wait` primary path, with `coi-serviceworker.js` and automatic WebAssembly JSPI fallback) with a 3000 ms Watchdog kill switch.
- **Real LVGL 9.6 D1001 System UI**: `artifacts/micropixel-sysui.wasm` runs MicroPixel's actual `portrait_800x1280` `SquareSystemUi` (3-column App Hall, pull-down Control Center, System Settings, 3 themes, 5-locale i18n, and Suspend-to-Hall with live frozen app thumbnails and instant resume).
- **Pixel- and sample-accurate core**: Uses `artifacts/micropixel-core.wasm` compiled directly from MicroPixel's C++23 `GuestScene`, `AppSurfaceCompositor`, `SoftwarePixelCompositor`, all 10 DirectSurface `raster_kernels`, font rasterizer, and 4-waveform `AudioMixer`.
- **D1001 hardware fidelity & virtual peripherals**: Interactive LSM6DS3TR-C 6-axis IMU tilt pad (plus Figure-8 preset and CSV/JSON trajectory playback), Suspend/Resume with frozen monotonic clock, GPIO/Battery/Haptics/Gamepad controls, PNG screenshot, 60 FPS video recording, IndexedDB KV persistence (`runtime_nvs` quotas), and an on-demand DevTools drawer (Console, ABI Trace, FPS/dirty-rect heatmap, Quotas).
- **Deterministic headless CI**: Run scripted scenarios and SHA-256 golden-frame checks for all 9 built-in apps in Node.js via `@micropixel/cli-headless`.

## Supported Boards

| Board ID | Device | MCU | Display | Shape / Safe Inset | Key Peripherals |
|---|---|---|---|---|---|
| `reterminal-d1001` *(default)* | Seeed reTerminal D1001 | ESP32-P4 | 800×1280 (RGB565) | Rect, SVG bezel | 3-pt touch, LSM6DS3TR-C 6-axis IMU, ES8311 audio, battery, power key, zero-compile Lua + WAMR |
| `xiao-pocket` | Seeed XIAO Pocket | ESP32-S3 | 480×480 (RGB565) | Square | Touch, 6-axis IMU, audio, battery, native Pocket Lua 5.4.9 |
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

## AI Vibe Coding (Lua-First Zero-Compile Skill + `scripts/vibe.py`)

Zero MCP configuration and zero C++ compiler required—works identically across **pi / Claude Code / Cursor / Codex / Antigravity / OpenCode** via standard `AGENTS.md`, `CLAUDE.md`, `.agents/skills/micropixel-vibe-coding/SKILL.md`, and `scripts/vibe.py`:

1. **One-Sentence Start**: Paste the prompt at the top of this README into your AI coding agent; it writes pure **Pocket Lua 5.4.9** (`lua/main.lua`), packs `.ccapp` in milliseconds via `python3 scripts/vibe.py`, hot-reloads the browser simulator, and runs PNG screenshot + interaction checks.
2. **Manual Watch Mode (optional)**:
   ```bash
   python3 server/sim_bridge.py --project /path/to/my-lua-app --watch --open
   ```
   When happy with the preview, click **Deploy** in the simulator toolbar: Lua `.ccapp` apps wrap directly into a zero-compile `MPXBNDL` and flash over Web Serial to D1001 in < 1 second (legacy C++ `.mpxsim` apps still lazily load `wamrc-riscv32.wasm` in-browser).
3. **Remote SSH Preview & Web Serial Flashing**: If running the agent/simulator on a remote SSH server, forward port `4178` from your local computer:
   ```bash
   ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4178:127.0.0.1:4178 USER@HOST
   ```
   Then open `http://127.0.0.1:4178/` in your local Chrome / Edge for both live preview and local USB Web Serial flashing.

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
