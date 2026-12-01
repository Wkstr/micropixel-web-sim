#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build wamrc-riscv32.wasm (WAMR 2.4.3 + LLVM 18 RISCV-only) via Emscripten.

Can execute either:
  1) Directly inside an environment with `emcmake` / `em++` on PATH (e.g., CI / emsdk container)
  2) From the host via `--docker` (default when `emcmake` is not on PATH), mounting
     the WAMR + LLVM source tree read-only into `emscripten/emsdk:3.1.68`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
WAMRC_WASM_DIR = Path(__file__).resolve().parent
DEFAULT_EMSDK_IMAGE = "emscripten/emsdk:3.1.68"
DEFAULT_OUTPUT_DIR = REPO_ROOT / "artifacts" / "wamrc"
DEFAULT_BUILD_DIR = REPO_ROOT / "build" / "wamrc-wasm"


def find_wamr_root(explicit: str | None) -> Path:
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit).expanduser())
    env_wamr = os.environ.get("WAMR_ROOT", "").strip()
    if env_wamr:
        candidates.append(Path(env_wamr).expanduser())
    env_mp = os.environ.get("MICROPIXEL_ROOT", "").strip()
    if env_mp:
        candidates.append(Path(env_mp).expanduser() / "firmware/espressif/components/wasm-micro-runtime")
    candidates.append(REPO_ROOT.parent / "micropixel/firmware/espressif/components/wasm-micro-runtime")
    for cand in candidates:
        if (cand / "wamr-compiler/main.c").is_file():
            return cand.resolve()
    raise SystemExit("Cannot find WAMR root (set --wamr-root or MICROPIXEL_ROOT)")


def run(cmd: list[str], cwd: Path | None = None, env: dict[str, str] | None = None) -> None:
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=cwd, env=env, check=True)


def can_execute(binary: Path) -> bool:
    if not binary.is_file():
        return False
    try:
        res = subprocess.run([str(binary), "--version"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        return res.returncode == 0
    except OSError:
        return False


def cmake_generator_args() -> list[str]:
    if shutil.which("ninja"):
        return ["-G", "Ninja"]
    return ["-G", "Unix Makefiles"]


def build_inside_emscripten(
    *,
    wamr_root: Path,
    llvm_src: Path,
    native_tblgen: Path,
    build_dir: Path,
    output_dir: Path,
    jobs: int,
    skip_llvm: bool,
    run_wasm_opt: bool,
) -> None:
    llvm_build = build_dir / "llvm-emscripten"
    wamrc_build = build_dir / "wamrc-emscripten"
    llvm_build.mkdir(parents=True, exist_ok=True)
    wamrc_build.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    gen_args = cmake_generator_args()

    # Ensure runnable native llvm-tblgen exists (rebuild inside container if missing or glibc mismatch)
    cached_tblgen = build_dir / "llvm-native-tblgen" / "bin" / "llvm-tblgen"
    if can_execute(native_tblgen):
        pass
    elif can_execute(cached_tblgen):
        native_tblgen = cached_tblgen
    else:
        native_llvm_build = build_dir / "llvm-native-tblgen"
        native_llvm_build.mkdir(parents=True, exist_ok=True)
        run([
            "cmake",
            *gen_args,
            "-S", str(llvm_src / "llvm"),
            "-B", str(native_llvm_build),
            "-DCMAKE_BUILD_TYPE=Release",
            "-DLLVM_TARGETS_TO_BUILD=RISCV",
            "-DLLVM_ENABLE_THREADS=OFF",
            "-DLLVM_INCLUDE_TESTS=OFF",
            "-DLLVM_INCLUDE_BENCHMARKS=OFF",
            "-DLLVM_INCLUDE_EXAMPLES=OFF",
            "-DLLVM_INCLUDE_DOCS=OFF",
            "-DLLVM_ENABLE_ZLIB=OFF",
            "-DLLVM_ENABLE_ZSTD=OFF",
            "-DLLVM_ENABLE_TERMINFO=OFF",
            "-DLLVM_ENABLE_LIBXML2=OFF",
        ])
        run(["cmake", "--build", str(native_llvm_build), "--target", "llvm-tblgen", "-j", str(jobs)])
        native_tblgen = native_llvm_build / "bin" / "llvm-tblgen"

    # Step 1: Cross-compile LLVM 18 (RISCV target only) with Emscripten
    llvm_config_cmake = llvm_build / "lib" / "cmake" / "llvm" / "LLVMConfig.cmake"
    if not (skip_llvm and llvm_config_cmake.is_file()):
        run([
            "emcmake", "cmake",
            *gen_args,
            "-S", str(llvm_src / "llvm"),
            "-B", str(llvm_build),
            "-DCMAKE_BUILD_TYPE=MinSizeRel",
            f"-DLLVM_TABLEGEN={native_tblgen}",
            "-DLLVM_TARGETS_TO_BUILD=RISCV",
            "-DLLVM_TARGET_ARCH=riscv32",
            "-DLLVM_DEFAULT_TARGET_TRIPLE=riscv32-unknown-elf",
            "-DLLVM_HOST_TRIPLE=wasm32-unknown-emscripten",
            "-DLLVM_ENABLE_THREADS=OFF",
            "-DLLVM_ENABLE_EH=OFF",
            "-DLLVM_ENABLE_RTTI=OFF",
            "-DLLVM_ENABLE_PIC=OFF",
            "-DLLVM_ENABLE_ZLIB=OFF",
            "-DLLVM_ENABLE_ZSTD=OFF",
            "-DLLVM_ENABLE_TERMINFO=OFF",
            "-DLLVM_ENABLE_LIBEDIT=OFF",
            "-DLLVM_ENABLE_LIBXML2=OFF",
            "-DLLVM_ENABLE_BINDINGS=OFF",
            "-DLLVM_ENABLE_BACKTRACES=OFF",
            "-DLLVM_ENABLE_CRASH_OVERRIDES=OFF",
            "-DLLVM_ENABLE_DUMP=OFF",
            "-DLLVM_BUILD_TOOLS=OFF",
            "-DLLVM_INCLUDE_TOOLS=OFF",
            "-DLLVM_BUILD_UTILS=OFF",
            "-DLLVM_INCLUDE_UTILS=OFF",
            "-DLLVM_INCLUDE_TESTS=OFF",
            "-DLLVM_INCLUDE_BENCHMARKS=OFF",
            "-DLLVM_INCLUDE_EXAMPLES=OFF",
            "-DLLVM_INCLUDE_DOCS=OFF",
            "-DLLVM_BUILD_LLVM_DYLIB=OFF",
            "-DLLVM_OPTIMIZED_TABLEGEN=OFF",
            "-DCMAKE_CROSSCOMPILING=ON",
            "-DCMAKE_C_FLAGS=-Os -ffunction-sections -fdata-sections",
            "-DCMAKE_CXX_FLAGS=-Os -fno-exceptions -fno-rtti -ffunction-sections -fdata-sections",
        ])
        # Build only the LLVM libraries actually linked by wamrc-riscv32 (plus cmake exports)
        llvm_targets = [
            "LLVMRISCVCodeGen",
            "LLVMRISCVAsmParser",
            "LLVMRISCVDesc",
            "LLVMRISCVInfo",
            "LLVMRISCVDisassembler",
            "LLVMCore",
            "LLVMPasses",
            "LLVMipo",
            "LLVMScalarOpts",
            "LLVMVectorize",
            "LLVMInstCombine",
            "LLVMTransformUtils",
            "LLVMAnalysis",
            "LLVMTarget",
            "LLVMMC",
            "LLVMMCParser",
            "LLVMBitWriter",
            "LLVMObject",
            "LLVMSupport",
            "LLVMCodeGen",
            "LLVMAsmPrinter",
            "LLVMSelectionDAG",
            "LLVMGlobalISel",
            "LLVMOrcJIT",
        ]
        run(["cmake", "--build", str(llvm_build), "--target", *llvm_targets, "-j", str(jobs)])

    # Step 2: Build wamrc-riscv32.mjs + wamrc-riscv32.wasm
    run([
        "emcmake", "cmake",
        *gen_args,
        "-S", str(WAMRC_WASM_DIR),
        "-B", str(wamrc_build),
        "-DCMAKE_BUILD_TYPE=MinSizeRel",
        f"-DWAMR_ROOT={wamr_root}",
        f"-DLLVM_DIR={llvm_build / 'lib' / 'cmake' / 'llvm'}",
    ])
    run(["cmake", "--build", str(wamrc_build), "--target", "wamrc-riscv32", "-j", str(jobs)])

    mjs_src = wamrc_build / "wamrc-riscv32.mjs"
    wasm_src = wamrc_build / "wamrc-riscv32.wasm"
    if not mjs_src.is_file() or not wasm_src.is_file():
        raise SystemExit(f"Expected build outputs not found in {wamrc_build}")

    mjs_dst = output_dir / "wamrc-riscv32.mjs"
    wasm_dst = output_dir / "wamrc-riscv32.wasm"
    shutil.copy2(mjs_src, mjs_dst)
    shutil.copy2(wasm_src, wasm_dst)

    wasm_opt_bin = shutil.which("wasm-opt") or ("/emsdk/upstream/bin/wasm-opt" if Path("/emsdk/upstream/bin/wasm-opt").is_file() else None)
    if run_wasm_opt and wasm_opt_bin:
        print("Running wasm-opt -Oz on wamrc-riscv32.wasm...", flush=True)
        opt_tmp = output_dir / "wamrc-riscv32.opt.wasm"
        run([wasm_opt_bin, "-Oz", "--enable-bulk-memory", "--enable-sign-ext", "--enable-nontrapping-float-to-int", str(wasm_dst), "-o", str(opt_tmp)])
        opt_tmp.replace(wasm_dst)

    wasm_bytes = wasm_dst.read_bytes()
    mjs_bytes = mjs_dst.read_bytes()
    manifest = {
        "schemaVersion": 1,
        "target": "riscv32-ilp32f",
        "wamrVersion": "2.4.3",
        "llvmVersion": "18.1.8",
        "wasmFile": "wamrc-riscv32.wasm",
        "jsFile": "wamrc-riscv32.mjs",
        "wasmBytes": len(wasm_bytes),
        "wasmSha256": hashlib.sha256(wasm_bytes).hexdigest(),
        "jsBytes": len(mjs_bytes),
        "jsSha256": hashlib.sha256(mjs_bytes).hexdigest(),
    }
    (output_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(
        f"Built wamrc-riscv32.wasm ({len(wasm_bytes) / (1024 * 1024):.2f} MiB, sha256={manifest['wasmSha256'][:12]})",
        flush=True,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wamr-root", default=None, help="Path to wasm-micro-runtime checkout")
    parser.add_argument("--llvm-src", default=None, help="Path to llvm-project checkout (defaults to <wamr-root>/core/deps/llvm)")
    parser.add_argument("--native-tblgen", default=None, help="Path to prebuilt native llvm-tblgen")
    parser.add_argument("--build-dir", default=str(DEFAULT_BUILD_DIR), help="Intermediate build directory")
    parser.add_argument("--output-dir", default=str(DEFAULT_OUTPUT_DIR), help="Final output directory")
    parser.add_argument("-j", "--jobs", type=int, default=max(1, min(12, os.cpu_count() or 4)))
    parser.add_argument("--skip-llvm", action="store_true", help="Reuse existing Emscripten LLVM build if present")
    parser.add_argument("--wasm-opt", action="store_true", help="Run wasm-opt -Oz on output wasm")
    parser.add_argument("--docker", action="store_true", help="Force running build inside Docker emsdk container")
    parser.add_argument("--no-docker", action="store_true", help="Force running directly on host")
    parser.add_argument("--docker-image", default=DEFAULT_EMSDK_IMAGE)
    args = parser.parse_args()

    wamr_root = find_wamr_root(args.wamr_root)
    llvm_src = Path(args.llvm_src).expanduser().resolve() if args.llvm_src else (wamr_root / "core/deps/llvm").resolve()
    native_tblgen = (
        Path(args.native_tblgen).expanduser().resolve()
        if args.native_tblgen
        else (llvm_src / "build/bin/llvm-tblgen").resolve()
    )
    build_dir = Path(args.build_dir).expanduser().resolve()
    output_dir = Path(args.output_dir).expanduser().resolve()

    use_docker = args.docker or (not args.no_docker and shutil.which("emcmake") is None)
    if use_docker:
        build_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)
        docker_cmd = [
            "docker", "run", "--rm",
            "-u", f"{os.getuid()}:{os.getgid()}",
            "-v", f"{REPO_ROOT}:/work/sim",
            "-v", f"{wamr_root}:/work/wamr:ro",
            "-w", "/work/sim",
            args.docker_image,
            "python3", "/work/sim/wamrc-wasm/build_wamrc_wasm.py",
            "--no-docker",
            "--wamr-root", "/work/wamr",
            "--llvm-src", "/work/wamr/core/deps/llvm",
            "--native-tblgen", "/work/wamr/core/deps/llvm/build/bin/llvm-tblgen",
            "--build-dir", "/work/sim/build/wamrc-wasm",
            "--output-dir", "/work/sim/artifacts/wamrc",
            "-j", str(args.jobs),
        ]
        if args.skip_llvm:
            docker_cmd.append("--skip-llvm")
        if args.wasm_opt:
            docker_cmd.append("--wasm-opt")
        run(docker_cmd)
        return 0

    build_inside_emscripten(
        wamr_root=wamr_root,
        llvm_src=llvm_src,
        native_tblgen=native_tblgen,
        build_dir=build_dir,
        output_dir=output_dir,
        jobs=args.jobs,
        skip_llvm=args.skip_llvm,
        run_wasm_opt=args.wasm_opt,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
