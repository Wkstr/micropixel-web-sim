#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build micropixel-core.wasm from MicroPixel's zero-ESP-dependency C++23 sources using WASI-SDK."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CORE_DIR = REPO_ROOT / "core"
DEFAULT_MICROPIXEL_ROOT = Path(os.environ.get("MICROPIXEL_ROOT", str(REPO_ROOT.parent / "micropixel"))).expanduser()
DEFAULT_OUTPUT = REPO_ROOT / "artifacts" / "micropixel-core.wasm"
BUILD_TMP_DIR = REPO_ROOT / "build"


def find_wasi_compiler(tool: str = "clang++") -> Path:
    env_key = "WASI_CLANGXX" if tool == "clang++" else "WASI_CLANG"
    direct = os.environ.get(env_key, "").strip()
    if direct and Path(direct).is_file():
        return Path(direct)

    sdk_path = os.environ.get("WASI_SDK_PATH", "").strip()
    if sdk_path:
        candidate = Path(sdk_path).expanduser() / "bin" / tool
        if candidate.is_file():
            return candidate

    cache_base = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel"
    candidates: list[Path] = [
        Path.home() / ".local" / "wasi-sdk" / "bin" / tool,
        BUILD_TMP_DIR / "toolchain" / "wasi-sdk" / "bin" / tool,
        cache_base / "wasi-sdk" / "bin" / tool,
    ]
    for root_opt in (Path.home() / ".local" / "opt", cache_base):
        if root_opt.is_dir():
            for entry in sorted(root_opt.glob("wasi-sdk*"), reverse=True):
                candidates.append(entry / "bin" / tool)
    for sys_opt in (Path("/opt/wasi-sdk"), *sorted(Path("/opt").glob("wasi-sdk*"), reverse=True)):
        candidates.append(sys_opt / "bin" / tool)

    for candidate in candidates:
        if candidate.is_file():
            return candidate

    raise RuntimeError(
        f"Cannot locate WASI-SDK {tool}. Set WASI_SDK_PATH or install WASI-SDK under ~/.local/wasi-sdk or ~/.local/opt/wasi-sdk-*"
    )


def stb_include_dir(mp_root: Path) -> Path:
    managed = mp_root / "firmware" / "espressif" / "managed_components" / "lvgl__lvgl"
    if (managed / "src" / "libs" / "tiny_ttf" / "stb_truetype_htcw.h").is_file():
        return managed
    return CORE_DIR / "third_party"


def source_lists(mp_root: Path) -> tuple[list[Path], list[Path]]:
    firmware_main = mp_root / "firmware" / "espressif" / "main"
    cpp_sources = [
        firmware_main / "platform" / "graphics" / "guest_scene.cpp",
        firmware_main / "platform" / "graphics" / "app_surface_compositor.cpp",
        firmware_main / "platform" / "graphics" / "pixel_compositor.cpp",
        firmware_main / "device" / "text.cpp",
        firmware_main / "runtime" / "graphics" / "raster_kernels.cpp",
        firmware_main / "platform" / "lvgl" / "fonts" / "font_registry.cpp",
        firmware_main / "platform" / "lvgl" / "fonts" / "font_cbin_loader.cpp",
        firmware_main / "platform" / "lvgl" / "fonts" / "bounded_ttf_font.cpp",
        firmware_main / "platform" / "lvgl" / "fonts" / "bitmap_font_rasterizer.cpp",
        firmware_main / "platform" / "audio" / "audio_mixer.cpp",
        CORE_DIR / "src" / "lv_font_fmt_txt_minimal.cpp",
        CORE_DIR / "src" / "core_exports.cpp",
    ]
    c_sources = [
        firmware_main / "platform" / "lvgl" / "fonts" / "builtin" / f"font_builtin_latin_{sz}.c"
        for sz in (10, 12, 14, 16, 18, 20, 24, 26, 32)
    ]
    return cpp_sources, c_sources


def compute_fingerprint(mp_root: Path, cpp_sources: list[Path], c_sources: list[Path], cxx: Path) -> str:
    h = hashlib.sha256()
    h.update(str(cxx).encode())
    h.update(Path(__file__).read_bytes())
    for shim in sorted((CORE_DIR / "shims").rglob("*.h")):
        h.update(str(shim).encode())
        h.update(shim.read_bytes())
    for src in [*cpp_sources, *c_sources]:
        h.update(str(src).encode())
        h.update(src.read_bytes())
    h.update((mp_root / "guest" / "abi" / "micropixel_abi.h").read_bytes())
    return h.hexdigest()


def build(output: Path, mp_root: Path, force: bool = False) -> Path:
    mp_root = mp_root.expanduser().resolve()
    firmware_main = mp_root / "firmware" / "espressif" / "main"
    guest_dir = mp_root / "guest"
    if not (guest_dir / "abi" / "micropixel_abi.h").is_file():
        raise RuntimeError(
            f"Upstream micropixel repo not found at {mp_root}. Set MICROPIXEL_ROOT or pass --micropixel-root."
        )

    cxx = find_wasi_compiler("clang++")
    cc = find_wasi_compiler("clang")
    cpp_sources, c_sources = source_lists(mp_root)
    fingerprint = compute_fingerprint(mp_root, cpp_sources, c_sources, cxx)

    BUILD_TMP_DIR.mkdir(parents=True, exist_ok=True)
    stamp_path = BUILD_TMP_DIR / "micropixel-core.wasm.stamp.json"
    if not force and output.is_file() and stamp_path.is_file():
        try:
            stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
            if stamp.get("fingerprint") == fingerprint:
                print(f"micropixel-core.wasm up to date ({output.stat().st_size} bytes)")
                return output
        except Exception:
            pass

    obj_dir = BUILD_TMP_DIR / "core-obj"
    obj_dir.mkdir(parents=True, exist_ok=True)
    output.parent.mkdir(parents=True, exist_ok=True)

    common_includes = [
        "-I", str(CORE_DIR / "shims"),
        "-I", str(firmware_main),
        "-I", str(guest_dir),
        "-I", str(stb_include_dir(mp_root)),
    ]
    common_flags = [
        "--target=wasm32-wasip1",
        "-O2",
        "-mbulk-memory",
        "-mnontrapping-fptoint",
        "-fno-exceptions",
        "-ffunction-sections",
        "-fdata-sections",
        "-Wno-unused-command-line-argument",
    ]

    objects: list[Path] = []
    for src in cpp_sources:
        obj = obj_dir / (src.stem + "_" + hashlib.sha256(str(src).encode()).hexdigest()[:8] + ".o")
        cmd = [str(cxx), "-std=c++23", "-fno-rtti", "-fno-threadsafe-statics", *common_flags, *common_includes, "-c", str(src), "-o", str(obj)]
        subprocess.run(cmd, check=True)
        objects.append(obj)

    for src in c_sources:
        obj = obj_dir / (src.stem + ".o")
        cmd = [str(cc), "-std=c17", *common_flags, *common_includes, "-c", str(src), "-o", str(obj)]
        subprocess.run(cmd, check=True)
        objects.append(obj)

    link_cmd = [
        str(cxx),
        "--target=wasm32-wasip1",
        "-mexec-model=reactor",
        "-O2",
        "-Wl,--gc-sections",
        "-Wl,--export-memory",
        "-Wl,--initial-memory=16777216",
        "-Wl,--max-memory=134217728",
        *[str(o) for o in objects],
        "-o",
        str(output),
    ]
    subprocess.run(link_cmd, check=True)

    stamp_path.write_text(json.dumps({"fingerprint": fingerprint, "size": output.stat().st_size}, indent=2) + "\n", encoding="utf-8")
    print(f"Built {output} ({output.stat().st_size} bytes)")
    return output


def verify(wasm_path: Path) -> None:
    node_check = f"""
import fs from 'node:fs';
const bytes = fs.readFileSync({json.dumps(str(wasm_path))});
const mod = new WebAssembly.Module(bytes);
const imports = WebAssembly.Module.imports(mod);
const exportsList = WebAssembly.Module.exports(mod).map(e => e.name);
const required = [
  'memory', '_initialize', 'mp_core_alloc', 'mp_core_free', 'mp_core_init',
  'mp_core_reset', 'mp_core_scene_submit', 'mp_core_surface_create',
  'mp_core_surface_destroy', 'mp_core_raster_upload_texture',
  'mp_core_raster_upload_palette', 'mp_core_raster_upload_warp',
  'mp_core_raster_submit', 'mp_core_surface_present_host',
  'mp_core_surface_present_guest', 'mp_core_texture_register',
  'mp_core_texture_unregister', 'mp_core_font_load_cbin',
  'mp_core_font_unload', 'mp_core_font_install_language_ttf',
  'mp_core_measure_text', 'mp_core_copy_dirty_rgba', 'mp_core_copy_full_rgba',
  'mp_core_audio_init', 'mp_core_audio_tone_play', 'mp_core_audio_stop_all',
  'mp_core_audio_set_master_volume', 'mp_core_audio_render_synth'
];
for (const name of required) {{
  if (!exportsList.includes(name)) {{
    throw new Error('Missing export: ' + name);
  }}
}}
const wasiStub = new Proxy({{}}, {{ get: () => () => 0 }});
const inst = new WebAssembly.Instance(mod, {{ wasi_snapshot_preview1: wasiStub }});
inst.exports._initialize();
const ok = inst.exports.mp_core_init(800, 1280, 3, 0, 2);
if (ok !== 1) throw new Error('mp_core_init failed');
const txt = new TextEncoder().encode('Hello MicroPixel');
const ptr = inst.exports.mp_core_alloc(txt.length);
const outPtr = inst.exports.mp_core_alloc(16);
new Uint8Array(inst.exports.memory.buffer, ptr, txt.length).set(txt);
const st = inst.exports.mp_core_measure_text(2, ptr, txt.length, outPtr);
const dv = new DataView(inst.exports.memory.buffer, outPtr, 16);
const w = dv.getUint32(4, true), h = dv.getUint32(8, true), bl = dv.getInt32(12, true);
if (st !== 0 || w === 0 || h === 0) throw new Error('measure_text failed: st=' + st + ' w=' + w + ' h=' + h);
console.log(JSON.stringify({{ verified: true, imports: imports.map(i => i.module + '.' + i.name), exportCount: exportsList.length, sampleText: {{ w, h, baseline: bl }} }}));
"""
    subprocess.run(["node", "--input-type=module", "-e", node_check], check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--micropixel-root",
        type=Path,
        default=DEFAULT_MICROPIXEL_ROOT,
        help="Path to the upstream micropixel repository (default: $MICROPIXEL_ROOT or ../micropixel)",
    )
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args(argv)

    wasm_path = build(args.output, mp_root=args.micropixel_root, force=args.force)
    if args.verify:
        verify(wasm_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
