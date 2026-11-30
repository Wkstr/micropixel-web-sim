#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build micropixel-sysui.wasm (LVGL 9.6 + D1001 portrait_800x1280 SquareSystemUi) using WASI-SDK."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SYSUI_DIR = REPO_ROOT / "sysui"
DEFAULT_MICROPIXEL_ROOT = Path(os.environ.get("MICROPIXEL_ROOT", str(REPO_ROOT.parent / "micropixel"))).expanduser()
DEFAULT_OUTPUT = REPO_ROOT / "artifacts" / "micropixel-sysui.wasm"
BUILD_TMP_DIR = REPO_ROOT / "build" / "sysui"

sys.path.insert(0, str(REPO_ROOT / "core"))
from build_core import find_wasi_compiler  # type: ignore[import-not-found]


def collect_lvgl_c_sources(lvgl_root: Path) -> list[Path]:
    """Collect LVGL 9.6 core C sources (excluding drivers, demos, examples, osal, and non-sw draw backends)."""
    src_dir = lvgl_root / "src"
    skip_dirs = {
        "drivers",
        "osal",
        "test",
        "vg_lite",
        "nxp",
        "renesas",
        "sdl",
        "opengles",
        "dma2d",
        "espressif",
        "eve",
        "nema_gfx",
        "thorvg",
        "lodepng",
        "libpng",
        "libjpeg_turbo",
        "tjpgd",
        "gif",
        "bmp",
        "qrcode",
        "barcode",
        "rle",
        "lz4",
        "freetype",
        "ffmpeg",
        "rlottie",
        "svg",
        "expat",
        "fsdrv",
        "gstreamer",
        "gltf",
        "frogfs",
        "libwebp",
    }
    sources: list[Path] = []
    for path in sorted(src_dir.rglob("*.c")):
        rel_parts = set(path.relative_to(src_dir).parts[:-1])
        if rel_parts & skip_dirs:
            continue
        # Keep only tiny_ttf under libs/
        if "libs" in rel_parts and "tiny_ttf" not in rel_parts and "bin_decoder" not in rel_parts:
            continue
        sources.append(path)
    # Include LVGL single-threaded OSAL none backend
    for osal_name in ("lv_os.c", "lv_os_none.c"):
        osal_file = src_dir / "osal" / osal_name
        if osal_file.is_file():
            sources.append(osal_file)
    return sources


def collect_square_common_sources(mp_root: Path) -> tuple[list[Path], list[Path]]:
    fw = mp_root / "firmware" / "espressif" / "main"
    cpp_sources = [
        fw / "host" / "ui" / "lvgl" / "square_common" / "action_sheet_presenter.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "app_management_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "appearance_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "default_keyboard.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "guest_gesture_hint_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_card_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_cover_cache.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_cover_codec.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_cover_mask.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_error_dialog.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_scene_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "hall_transition_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "host_ui_theme.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "launch_screen_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "power_management_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "remote_control_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "square_system_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "square_ui_state.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "status_layer_transition.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "status_layer_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "system_detail_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "system_information_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "system_menu_ui.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "virtualized_hall_policy.cpp",
        fw / "host" / "ui" / "lvgl" / "square_common" / "wifi_settings_ui.cpp",
        fw / "host" / "ui" / "system_gesture_router.cpp",
        fw / "host" / "ui" / "system_locale.cpp",
        fw / "device" / "text.cpp",
        fw / "platform" / "lvgl" / "fonts" / "bounded_ttf_font.cpp",
        SYSUI_DIR / "src" / "sysui_shims.cpp",
        SYSUI_DIR / "src" / "sysui_exports.cpp",
    ]
    c_sources = [
        fw / "host" / "ui" / "lvgl" / "square_common" / "icons" / "wifi_status_icons.c",
        fw / "host" / "ui" / "lvgl" / "square_common" / "icons" / "cellular_status_icons.c",
        *[
            fw / "platform" / "lvgl" / "fonts" / "builtin" / f"font_builtin_latin_{sz}.c"
            for sz in (14, 18, 24, 32)
        ],
    ]
    return cpp_sources, c_sources


def generate_host_strings(mp_root: Path, gen_dir: Path) -> Path:
    gen_dir.mkdir(parents=True, exist_ok=True)
    out_header = gen_dir / "host_strings.hpp"
    out_json = gen_dir / "host_strings.json"
    subprocess.run(
        [
            sys.executable,
            str(mp_root / "tools" / "generate_localization.py"),
            "--catalog-dir",
            str(mp_root / "firmware" / "espressif" / "main" / "host" / "ui" / "i18n"),
            "--default-locale",
            "en",
            "--cpp-namespace",
            "host_strings",
            "--output-header",
            str(out_header),
            "--report",
            str(out_json),
        ],
        check=True,
    )
    return out_header


def build(output: Path, mp_root: Path, force: bool = False) -> Path:
    mp_root = mp_root.expanduser().resolve()
    lvgl_root = mp_root / "firmware" / "espressif" / "managed_components" / "lvgl__lvgl"
    if not (lvgl_root / "lvgl.h").is_file():
        raise RuntimeError(f"LVGL 9.6 sources not found at {lvgl_root}")

    cxx = find_wasi_compiler("clang++")
    cc = find_wasi_compiler("clang")

    gen_dir = BUILD_TMP_DIR / "generated"
    generate_host_strings(mp_root, gen_dir)

    lvgl_c_sources = collect_lvgl_c_sources(lvgl_root)
    cpp_sources, extra_c_sources = collect_square_common_sources(mp_root)
    all_c_sources = [*lvgl_c_sources, *extra_c_sources]

    obj_dir = BUILD_TMP_DIR / "obj"
    obj_dir.mkdir(parents=True, exist_ok=True)
    output.parent.mkdir(parents=True, exist_ok=True)

    includes = [
        "-I", str(SYSUI_DIR / "shims"),
        "-I", str(SYSUI_DIR),
        "-I", str(gen_dir),
        "-I", str(lvgl_root),
        "-I", str(mp_root / "firmware" / "espressif" / "main"),
        "-I", str(mp_root / "guest"),
    ]
    common_flags = [
        "--target=wasm32-wasip1",
        "-O2",
        "-D_GNU_SOURCE",
        "-mbulk-memory",
        "-mnontrapping-fptoint",
        "-DLV_CONF_INCLUDE_SIMPLE",
        "-DLV_LVGL_H_INCLUDE_SIMPLE",
        "-ffunction-sections",
        "-fdata-sections",
        "-Wno-unused-command-line-argument",
        "-Wno-unused-function",
        "-Wno-unused-parameter",
    ]

    tasks: list[tuple[list[str], Path, Path]] = []
    objects: list[Path] = []

    # Track newest local shim/config/generated header so struct layout changes always recompile.
    header_mtimes = [
        p.stat().st_mtime
        for p in [*SYSUI_DIR.rglob("*.h"), *SYSUI_DIR.rglob("*.hpp"), *gen_dir.rglob("*.hpp")]
        if p.is_file()
    ]
    newest_header_mtime = max(header_mtimes, default=0.0)
    lv_conf_mtime = (SYSUI_DIR / "lv_conf.h").stat().st_mtime if (SYSUI_DIR / "lv_conf.h").is_file() else 0.0

    for src in all_c_sources:
        tag = hashlib.sha256(str(src).encode()).hexdigest()[:8]
        obj = obj_dir / f"{src.stem}_{tag}.o"
        objects.append(obj)
        if not force and obj.is_file() and obj.stat().st_mtime >= max(src.stat().st_mtime, lv_conf_mtime):
            continue
        cmd = [str(cc), "-std=c17", *common_flags, *includes, "-c", str(src), "-o", str(obj)]
        tasks.append((cmd, src, obj))

    for src in cpp_sources:
        tag = hashlib.sha256(str(src).encode()).hexdigest()[:8]
        obj = obj_dir / f"{src.stem}_{tag}.o"
        objects.append(obj)
        if (
            not force
            and obj.is_file()
            and obj.stat().st_mtime >= max(src.stat().st_mtime, newest_header_mtime)
            and src.parent != SYSUI_DIR / "src"
        ):
            continue
        cmd = [
            str(cxx),
            "-std=c++23",
            "-fno-exceptions",
            "-fno-rtti",
            "-fno-threadsafe-statics",
            *common_flags,
            *includes,
            "-c",
            str(src),
            "-o",
            str(obj),
        ]
        tasks.append((cmd, src, obj))

    if tasks:
        print(f"Compiling {len(tasks)} translation units ({len(lvgl_c_sources)} LVGL + {len(cpp_sources)} C++)...")

        def run_compile(item: tuple[list[str], Path, Path]) -> None:
            cmd, src, _obj = item
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode != 0:
                raise RuntimeError(f"Compile failed for {src}:\n{proc.stderr}\n{proc.stdout}")

        with ThreadPoolExecutor(max_workers=os.cpu_count() or 8) as pool:
            list(pool.map(run_compile, tasks))

    link_cmd = [
        str(cxx),
        "--target=wasm32-wasip1",
        "-mexec-model=reactor",
        "-O2",
        "-Wl,--gc-sections",
        "-Wl,--export-memory",
        "-Wl,--initial-memory=33554432",
        "-Wl,--max-memory=134217728",
        *[str(o) for o in objects],
        "-o",
        str(output),
    ]
    print(f"Linking {output.name} ({len(objects)} objects)...")
    subprocess.run(link_cmd, check=True)
    print(f"Built {output} ({output.stat().st_size} bytes)")
    return output


def verify(wasm_path: Path) -> None:
    node_check = f"""
import fs from 'node:fs';
import crypto from 'node:crypto';
const bytes = fs.readFileSync({json.dumps(str(wasm_path))});
const mod = new WebAssembly.Module(bytes);
const wasiStub = new Proxy({{}}, {{ get: () => () => 0 }});
const inst = new WebAssembly.Instance(mod, {{ wasi_snapshot_preview1: wasiStub }});
inst.exports._initialize();
if (inst.exports.mp_sysui_init() !== 1) throw new Error('mp_sysui_init failed');
const tsv = new TextEncoder().encode('snake\\tmicropixel.snake\\tJuicy Snake\\t0.1.1\\t975\\nblocks\\tmicropixel.blocks\\tJuicy Blocks\\t0.1.2\\t686\\n');
const tsvPtr = inst.exports.mp_sysui_alloc(tsv.length);
new Uint8Array(inst.exports.memory.buffer, tsvPtr, tsv.length).set(tsv);
inst.exports.mp_sysui_set_apps_tsv(tsvPtr, tsv.length);
inst.exports.mp_sysui_free(tsvPtr);
inst.exports.mp_sysui_tick(32);
const dirtyPtr = inst.exports.mp_sysui_alloc(16);
const hasDirty = inst.exports.mp_sysui_take_dirty_rect(dirtyPtr);
const dv = new DataView(inst.exports.memory.buffer, dirtyPtr, 16);
const rect = [dv.getUint32(0, true), dv.getUint32(4, true), dv.getUint32(8, true), dv.getUint32(12, true)];
const rgbaPtr = inst.exports.mp_sysui_copy_full_rgba();
const rgba = new Uint8Array(inst.exports.memory.buffer, rgbaPtr, 800 * 1280 * 4);
let nonBlack = 0;
for (let i = 0; i < rgba.length; i += 4) {{
  if (rgba[i] > 10 || rgba[i+1] > 10 || rgba[i+2] > 10) nonBlack++;
}}
const sha = crypto.createHash('sha256').update(rgba).digest('hex').slice(0, 12);
console.log(JSON.stringify({{ verified: true, hasDirty, rect, nonBlackPixels: nonBlack, sha }}));
if (nonBlack < 1000) throw new Error('Rendered LVGL Hall appears blank! nonBlack=' + nonBlack);
"""
    subprocess.run(["node", "--input-type=module", "-e", node_check], check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--micropixel-root", type=Path, default=DEFAULT_MICROPIXEL_ROOT)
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
