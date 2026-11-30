#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Sync ABI definitions, board profiles, micropixel-core.wasm, and built-in .mpxsim apps from upstream micropixel."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MICROPIXEL_ROOT = Path(os.environ.get("MICROPIXEL_ROOT", str(REPO_ROOT.parent / "micropixel"))).expanduser()


def run_step(label: str, cmd: list[str]) -> None:
    print(f"==> {label}")
    subprocess.run(cmd, cwd=REPO_ROOT, check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--micropixel-root",
        type=Path,
        default=DEFAULT_MICROPIXEL_ROOT,
        help="Path to the upstream micropixel repository (default: $MICROPIXEL_ROOT or ../micropixel)",
    )
    parser.add_argument("--with-conformance", action="store_true", help="Also build the 23 conformance .wasm tests")
    parser.add_argument("--force", action="store_true", help="Force rebuild core & apps even if up to date")
    args = parser.parse_args(argv)

    mp_root = str(args.micropixel_root.expanduser().resolve())
    extra_force = ["--force"] if args.force else []

    run_step("Generate ABI TypeScript bindings", [sys.executable, "scripts/generate_abi_ts.py", "--micropixel-root", mp_root])
    run_step("Generate board profiles JSON", [sys.executable, "scripts/generate_board_profiles.py", "--micropixel-root", mp_root])
    run_step(
        "Build & verify micropixel-core.wasm",
        [sys.executable, "core/build_core.py", "--micropixel-root", mp_root, "--verify", *extra_force],
    )
    run_step(
        "Build & verify D1001 LVGL 9.6 micropixel-sysui.wasm",
        [sys.executable, "sysui/build_sysui.py", "--micropixel-root", mp_root, "--verify", *extra_force],
    )
    run_step(
        "Build & package built-in .mpxsim apps",
        [sys.executable, "core/build_builtin_apps.py", "--micropixel-root", mp_root, *extra_force],
    )
    if args.with_conformance:
        run_step(
            "Build 23 conformance .wasm tests",
            [sys.executable, "core/build_builtin_apps.py", "--micropixel-root", mp_root, "--conformance", *extra_force],
        )

    print("Upstream sync completed. Run `pnpm build && pnpm test && pnpm test:apps` to verify.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
