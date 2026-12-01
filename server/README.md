# MicroPixel Cloud Bundle Packager Service

Stateless HTTP service that compiles `.mpxsim` / `.wasm` Guest apps into hardware-ready MicroPixel `MPXBNDL` (`.bundle.bin`) packages using pinned `wamrc 2.4.3`.

Once deployed, set the GitHub repository variable `PACKAGER_URL` (e.g. `https://packager.example.com`) so the public GitHub Pages simulator can deploy any simulated app directly to USB hardware via Web Serial with **zero local installation** on the user's machine.

## Endpoints

- `GET /api/v1/health` — returns available AOT targets (`riscv32-ilp32f`, `xtensa`) and `wamrc` versions.
- `POST /api/v1/package?target=riscv32-ilp32f` — accepts raw `.mpxsim` (ZIP) or `.wasm` body (up to 16 MiB) and returns `application/vnd.micropixel.app` `.bundle.bin` with `X-MicroPixel-App-Id`, `X-MicroPixel-Target`, `X-MicroPixel-Version`, `X-MicroPixel-Sha256`, and CORS/CORP headers (`Cross-Origin-Resource-Policy: cross-origin`).

## Deploy with Docker (Railway / Fly.io / Render / VPS)

```bash
docker build -f server/Dockerfile.packager -t micropixel-packager .
docker run -p 8080:8080 micropixel-packager
```

To also support ESP32-S3 (`xtensa`) alongside ESP32-P4 (`riscv32-ilp32f`), pass `--build-arg XTENSA_WAMRC_URL=<url-to-xtensa-wamrc-tarball>` or mount `wamrc-xtensa` and set `XTENSA_WAMRC`.

## Local Development

`server/sim_bridge.py` embeds the exact same packager at `/api/sim/package-bundle` and `/api/sim/packager-health` automatically whenever `WAMRC` (and optionally `XTENSA_WAMRC`) is available locally.
