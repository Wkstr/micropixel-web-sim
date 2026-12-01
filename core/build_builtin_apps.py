#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build MicroPixel Guest apps (.mpxsim ZIPs) and conformance tests (.wasm) without requiring wamrc."""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import subprocess
import sys
import zipfile
from pathlib import Path

try:
    from PIL import Image  # type: ignore[import-not-found]
except ImportError:
    Image = None  # type: ignore[assignment]

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MICROPIXEL_ROOT = Path(os.environ.get("MICROPIXEL_ROOT", str(REPO_ROOT.parent / "micropixel"))).expanduser()
ARTIFACTS_ROOT = REPO_ROOT / "artifacts"
BUILD_TMP_DIR = REPO_ROOT / "build"
HALL_COVER_SIZE = 200
EXCLUDED_BUILTIN_APPS = frozenset({"font-benchmark", "polygon-benchmark"})


def find_wasi_clangxx() -> Path:
    from build_core import find_wasi_compiler  # type: ignore[import-not-found]
    return find_wasi_compiler("clang++")


def fnv1a32(name: str) -> int:
    value = 0x811C9DC5
    for byte in name.encode("utf-8"):
        value ^= byte
        value = (value * 0x01000193) & 0xFFFFFFFF
    return value


def build_wasm_for_project(project_dir: Path, out_dir: Path, mp_root: Path, force: bool = False) -> Path:
    """Invoke upstream tools/micropixel build --wasm-only so i18n/assets/sfx generators & object caching stay 100% canonical."""
    wasi_cxx = find_wasi_clangxx()
    env = {**os.environ, "WASI_CLANGXX": str(wasi_cxx), "WASI_SDK_PATH": str(wasi_cxx.parent.parent)}
    cmd = [
        sys.executable,
        str(mp_root / "tools" / "micropixel"),
        "build",
        str(project_dir),
        "--wasm-only",
        "--output-dir",
        str(out_dir),
    ]
    if force:
        cmd.append("--force")
    subprocess.run(cmd, env=env, check=True)
    name = project_dir.name
    wasm_path = out_dir / f"{name}.wasm"
    if not wasm_path.is_file():
        candidates = list(out_dir.glob("*.wasm"))
        if not candidates:
            raise RuntimeError(f"No .wasm produced in {out_dir}")
        wasm_path = candidates[0]
    return wasm_path


def _export_cover_thumbnail(raw_bytes: bytes, fmt: str, dest_stem: Path) -> Path | None:
    """Export a 200x200 center-cropped cover thumbnail (preserving PNG alpha) for fast Hall loading."""
    fmt_lower = fmt.lower()
    if fmt_lower not in ("png", "jpeg", "jpg"):
        return None
    dest_stem.parent.mkdir(parents=True, exist_ok=True)
    if Image is not None:
        try:
            with Image.open(io.BytesIO(raw_bytes)) as im:
                w, h = im.size
                if w > 0 and h > 0:
                    side = min(w, h)
                    left = (w - side) // 2
                    top = (h - side) // 2
                    cropped = im.crop((left, top, left + side, top + side))
                    resample = getattr(Image, "Resampling", Image).LANCZOS
                    resized = cropped.resize((HALL_COVER_SIZE, HALL_COVER_SIZE), resample)
                    has_alpha = resized.mode in ("RGBA", "LA") or (
                        resized.mode == "P" and "transparency" in resized.info
                    )
                    if fmt_lower == "png" or has_alpha:
                        out_path = dest_stem.with_suffix(".png")
                        if has_alpha:
                            resized.convert("RGBA").save(out_path, format="PNG", optimize=True)
                        else:
                            resized.convert("RGB").save(out_path, format="PNG", optimize=True)
                        return out_path
                    out_path = dest_stem.with_suffix(".jpg")
                    resized.convert("RGB").save(out_path, format="JPEG", quality=88, optimize=True)
                    return out_path
        except Exception:
            pass
    ext = ".jpg" if fmt_lower in ("jpeg", "jpg") else ".png"
    out_path = dest_stem.with_suffix(ext)
    out_path.write_bytes(raw_bytes)
    return out_path


def extract_cover_from_mpxsim(mpxsim_path: Path, covers_dir: Path) -> Path | None:
    """Extract the launch/cover PNG or JPEG from an existing .mpxsim archive into covers_dir."""
    with zipfile.ZipFile(mpxsim_path, "r") as zf:
        if "manifest.json" not in zf.namelist():
            return None
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        assets = manifest.get("assets", [])
        launch_name = manifest.get("launch_asset") or "launch"
        chosen = None
        for item in assets:
            if item.get("name") == launch_name and str(item.get("format", "")).lower() in ("png", "jpeg", "jpg"):
                chosen = item
                break
        if chosen is None:
            for item in assets:
                name_l = str(item.get("name", "")).lower()
                if ("launch" in name_l or "cover" in name_l) and str(item.get("format", "")).lower() in (
                    "png",
                    "jpeg",
                    "jpg",
                ):
                    chosen = item
                    break
        if chosen is None:
            return None
        asset_path = chosen["path"]
        if asset_path not in zf.namelist():
            return None
        return _export_cover_thumbnail(
            zf.read(asset_path),
            str(chosen.get("format", "png")),
            covers_dir / mpxsim_path.stem,
        )


def package_mpxsim(
    project_dir: Path,
    wasm_path: Path,
    dest_zip: Path,
    covers_dir: Path | None = None,
) -> dict:
    app_json = json.loads((project_dir / "app.json").read_text(encoding="utf-8"))
    assets_meta: list[dict] = []
    files_to_pack: list[tuple[str, bytes]] = []
    launch_asset_name = app_json.get("launch_asset")
    cover_bytes: tuple[bytes, str] | None = None

    manifest_rel = app_json.get("asset_manifest")
    if manifest_rel:
        manifest_path = project_dir / manifest_rel
        if manifest_path.is_file():
            asset_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            base_dir = manifest_path.parent
            for item in asset_manifest.get("assets", []):
                rel_path = item["path"]
                full_path = base_dir / rel_path
                if not full_path.is_file():
                    continue
                zip_rel = f"assets/{rel_path}"
                data = full_path.read_bytes()
                fmt = item.get("format", "png")
                files_to_pack.append((zip_rel, data))
                assets_meta.append(
                    {
                        "id": fnv1a32(item["name"]),
                        "name": item["name"],
                        "format": fmt,
                        "path": zip_rel,
                    }
                )
                target_name = launch_asset_name or "launch"
                if item["name"] == target_name and str(fmt).lower() in ("png", "jpeg", "jpg"):
                    cover_bytes = (data, str(fmt))

    wasm_bytes = wasm_path.read_bytes()
    sim_manifest: dict = {
        "schema_version": 1,
        "app_id": app_json.get("app_id", f"micropixel.{project_dir.name}"),
        "version": app_json.get("version", "0.1.0"),
        "title": app_json.get("title", project_dir.name),
        "pinned_memory": bool(app_json.get("pinned_memory", False)),
        "wasm": "app.wasm",
        "wasm_sha256": hashlib.sha256(wasm_bytes).hexdigest(),
        "assets": assets_meta,
    }
    if launch_asset_name:
        sim_manifest["launch_asset"] = launch_asset_name

    dest_zip.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(dest_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(sim_manifest, indent=2, ensure_ascii=False))
        zf.writestr("app.wasm", wasm_bytes)
        for zip_rel, data in files_to_pack:
            zf.writestr(zip_rel, data)

    title_raw = sim_manifest["title"]
    if isinstance(title_raw, dict):
        vals = title_raw.get("values", {})
        title = vals.get(title_raw.get("default", "en")) or next(iter(vals.values()), project_dir.name)
    else:
        title = str(title_raw)

    entry: dict = {
        "id": project_dir.name,
        "appId": sim_manifest["app_id"],
        "title": title,
        "version": sim_manifest["version"],
        "packageUrl": f"./artifacts/apps/{project_dir.name}.mpxsim",
        "sizeBytes": dest_zip.stat().st_size,
    }
    if covers_dir is not None and cover_bytes is not None:
        exported = _export_cover_thumbnail(cover_bytes[0], cover_bytes[1], covers_dir / project_dir.name)
        if exported is not None:
            entry["coverUrl"] = f"./artifacts/apps/covers/{exported.name}"
    return entry


def build_conformance_tests(out_dir: Path, mp_root: Path, force: bool = False) -> list[Path]:
    conformance_dir = mp_root / "guest" / "tests" / "conformance"
    wasi_cxx = find_wasi_clangxx()
    env = {**os.environ, "WASI_CLANGXX": str(wasi_cxx), "WASI_SDK_PATH": str(wasi_cxx.parent.parent)}
    out_dir.mkdir(parents=True, exist_ok=True)
    results: list[Path] = []
    for src in sorted(conformance_dir.glob("*.cpp")):
        test_dir = out_dir / src.stem
        wasm_path = test_dir / f"{src.stem}.wasm"
        if not force and wasm_path.is_file() and wasm_path.stat().st_mtime >= src.stat().st_mtime:
            results.append(wasm_path)
            continue
        cmd = [
            sys.executable,
            str(mp_root / "tools" / "micropixel"),
            "build",
            str(src),
            "--wasm-only",
            "--output-dir",
            str(test_dir),
        ]
        if force:
            cmd.append("--force")
        subprocess.run(cmd, env=env, check=True)
        results.append(wasm_path)
    return results


def main(argv: list[str] | None = None) -> int:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--micropixel-root",
        type=Path,
        default=DEFAULT_MICROPIXEL_ROOT,
        help="Path to the upstream micropixel repository (default: $MICROPIXEL_ROOT or ../micropixel)",
    )
    parser.add_argument("--app", type=Path, help="Build a single app directory into .mpxsim")
    parser.add_argument("--output", type=Path, help="Output path for single --app .mpxsim")
    parser.add_argument("--conformance", action="store_true", help="Build all 23 guest/tests/conformance/*.cpp")
    parser.add_argument(
        "--extract-covers",
        action="store_true",
        help="Extract 200x200 cover thumbnails from existing artifacts/apps/*.mpxsim and update catalog.json",
    )
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args(argv)

    if args.extract_covers:
        apps_out = ARTIFACTS_ROOT / "apps"
        covers_dir = apps_out / "covers"
        catalog_path = apps_out / "catalog.json"
        catalog_data = json.loads(catalog_path.read_text(encoding="utf-8"))
        extracted = 0
        for item in catalog_data.get("apps", []):
            mpxsim = apps_out / f"{item['id']}.mpxsim"
            if not mpxsim.is_file():
                continue
            cover_path = extract_cover_from_mpxsim(mpxsim, covers_dir)
            if cover_path is not None:
                item["coverUrl"] = f"./artifacts/apps/covers/{cover_path.name}"
                extracted += 1
            else:
                item.pop("coverUrl", None)
        catalog_path.write_text(json.dumps(catalog_data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"Extracted {extracted} covers under {covers_dir} and updated {catalog_path}")
        return 0

    mp_root = args.micropixel_root.expanduser().resolve()
    if not (mp_root / "tools" / "micropixel").is_file():
        print(
            f"Upstream micropixel repo not found at {mp_root}. Set MICROPIXEL_ROOT or pass --micropixel-root.",
            file=sys.stderr,
        )
        return 1

    if args.conformance:
        built = build_conformance_tests(BUILD_TMP_DIR / "conformance", mp_root=mp_root, force=args.force)
        print(f"Built {len(built)} conformance .wasm modules under {BUILD_TMP_DIR / 'conformance'}")
        return 0

    if args.app:
        project_dir = args.app.resolve()
        out_dir = BUILD_TMP_DIR / "app-obj" / project_dir.name
        wasm = build_wasm_for_project(project_dir, out_dir, mp_root=mp_root, force=args.force)
        dest = args.output or (ARTIFACTS_ROOT / "apps" / f"{project_dir.name}.mpxsim")
        info = package_mpxsim(project_dir, wasm, dest)
        print(json.dumps(info))
        return 0

    guest_apps_dir = mp_root / "guest" / "apps"
    apps_out = ARTIFACTS_ROOT / "apps"
    covers_dir = apps_out / "covers"
    catalog: list[dict] = []
    for app_dir in sorted(
        p
        for p in guest_apps_dir.iterdir()
        if p.is_dir() and (p / "app.json").is_file() and p.name not in EXCLUDED_BUILTIN_APPS
    ):
        obj_dir = BUILD_TMP_DIR / "app-obj" / app_dir.name
        wasm = build_wasm_for_project(app_dir, obj_dir, mp_root=mp_root, force=args.force)
        dest = apps_out / f"{app_dir.name}.mpxsim"
        catalog.append(package_mpxsim(app_dir, wasm, dest, covers_dir=covers_dir))
        print(f"Packaged {app_dir.name} -> {dest} ({dest.stat().st_size} bytes)")

    catalog_path = apps_out / "catalog.json"
    catalog_path.write_text(json.dumps({"schemaVersion": 1, "apps": catalog}, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {catalog_path} ({len(catalog)} apps)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
