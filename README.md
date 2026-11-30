# MicroPixel Web Simulator

Pure-browser & headless Node.js simulator for [MicroPixel](https://github.com/78/micropixel) Guest WebAssembly apps (ABI 2.0).

- **Native Guest Wasm execution** in an isolated Web Worker (`SharedArrayBuffer` + `Atomics.wait` primary path with `coi-serviceworker.js` for GitHub Pages and automatic WebAssembly JSPI fallback)
- **Zero-drift rendering & audio core**: `artifacts/micropixel-core.wasm` is compiled directly from MicroPixel's zero-ESP-dependency C++23 `GuestScene`, `AppSurfaceCompositor`, `SoftwarePixelCompositor`, all 10 `raster_kernels`, font rasterizer, and 4-waveform `AudioMixer`
- **Multi-board profiles**: 10 display-equipped boards (default `reterminal-d1001` with SVG bezel, `sensecap-watcher` circular display + knob, `esp-mosaico` rounded display, `metalio-claw4`, etc.) + `null` headless gate
- **Prebuilt static deployment**: includes prebuilt `artifacts/micropixel-core.wasm` and 11 built-in `.mpxsim` sample apps so deploying to GitHub Pages / static hosts requires only Node.js + pnpm (no WASI-SDK or ESP-IDF needed in CI)

## Quick Start (Local)

```bash
pnpm install
pnpm run build
pnpm run serve
# Open http://127.0.0.1:4178
```

Or run the Vite dev server with HMR:

```bash
pnpm run dev
```

## Testing

```bash
pnpm run test                              # Vitest unit tests (@micropixel/sim-core)
pnpm run test:apps                         # Headless Node.js smoke tests across all 11 built-in apps
python3 -m unittest tests/test_web_sim.py  # Packaging & local COOP/COEP HTTP bridge tests
```

## Deploy to GitHub Pages

This repository ships with `.github/workflows/deploy-pages.yml` and `apps/web/public/coi-serviceworker.js`:

1. Create a GitHub repository and push `main`:
   ```bash
   git remote add origin <your-github-repo-url>
   git push -u origin main
   ```
2. On GitHub, open **Settings → Pages → Build and deployment → Source** and select **GitHub Actions**.
3. The **Deploy to GitHub Pages** workflow runs automatically on push to `main` (or manually via **Actions → Deploy to GitHub Pages → Run workflow**) and publishes `apps/web/dist/`.

> Note: GitHub Pages does not support custom HTTP response headers. On first visit, `coi-serviceworker.js` activates Cross-Origin Isolation and reloads once so `SharedArrayBuffer + Atomics.wait` works seamlessly (and automatically falls back to WebAssembly JSPI if Service Workers are blocked).

## Syncing Upstream MicroPixel Changes

Whenever the upstream `micropixel` repository updates ABI headers, board profiles, rendering/audio core, or built-in apps, run locally with WASI-SDK installed:

```bash
MICROPIXEL_ROOT=../micropixel pnpm run sync:upstream
pnpm run build
pnpm run test
pnpm run test:apps
```

To also rebuild and run all 23 upstream ABI conformance tests locally:

```bash
MICROPIXEL_ROOT=../micropixel pnpm run sync:conformance
pnpm run test:conformance
```

## Repository Layout

```text
├── apps/web/                 # Browser SPA (Vite + Worker + AudioWorklet + skins)
├── packages/sim-core/        # Isomorphic ABI 2.0 host runtime (Browser + Node.js)
├── packages/cli-headless/    # Headless deterministic scenario & app test runner
├── artifacts/                # Prebuilt micropixel-core.wasm + 11 built-in .mpxsim apps
├── core/                     # core_exports.cpp, shims, WASI-SDK build scripts
├── scripts/                  # Upstream sync & ABI/board profile generators
├── server/                   # Local COOP/COEP HTTP dev server & control bridge
└── tests/                    # Python packaging & HTTP bridge unit tests
```
