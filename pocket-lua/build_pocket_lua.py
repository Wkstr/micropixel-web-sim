#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build pocket-lua.wasm from Seeed-XIAO-Pocket-Firmware's Lua 5.4.9 sandbox and pocket_sdk."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
POCKET_LUA_DIR = REPO_ROOT / "pocket-lua"
DEFAULT_POCKET_ROOT = Path(
    os.environ.get("XIAO_POCKET_ROOT", str(REPO_ROOT.parent / "Seeed-XIAO-Pocket-Firmware"))
).expanduser()
DEFAULT_OUTPUT = REPO_ROOT / "artifacts" / "pocket-lua.wasm"
DEFAULT_SDK_JSON = REPO_ROOT / "artifacts" / "pocket-codecraft-sdk.json"
DEFAULT_POCKET_APPS_DIR = REPO_ROOT / "artifacts" / "pocket-apps"
BUILD_TMP_DIR = REPO_ROOT / "build"


def find_wasi_clang() -> Path:
    direct = os.environ.get("WASI_CLANG", "").strip()
    if direct and Path(direct).is_file():
        return Path(direct)

    sdk_path = os.environ.get("WASI_SDK_PATH", "").strip()
    if sdk_path:
        candidate = Path(sdk_path).expanduser() / "bin" / "clang"
        if candidate.is_file():
            return candidate

    cache_base = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel"
    candidates: list[Path] = [
        Path.home() / ".local" / "wasi-sdk" / "bin" / "clang",
        BUILD_TMP_DIR / "toolchain" / "wasi-sdk" / "bin" / "clang",
        cache_base / "wasi-sdk" / "bin" / "clang",
    ]
    for root_opt in (Path.home() / ".local" / "opt", cache_base):
        if root_opt.is_dir():
            for entry in sorted(root_opt.glob("wasi-sdk*"), reverse=True):
                candidates.append(entry / "bin" / "clang")
    for sys_opt in (Path("/opt/wasi-sdk"), *sorted(Path("/opt").glob("wasi-sdk*"), reverse=True)):
        candidates.append(sys_opt / "bin" / "clang")

    for candidate in candidates:
        if candidate.is_file():
            return candidate

    raise RuntimeError("Cannot locate WASI-SDK clang. Set WASI_SDK_PATH or install under ~/.local/opt/wasi-sdk-*")


def export_codecraft_sdk_json(pocket_root: Path, out_path: Path) -> None:
    """Bundle CodeCraft's base Lua SDK (codecraft.*) and default __cc_agent.lua into JSON
    so browser/Node can pack raw lua/ projects into CCLP + .ccapp without external files."""
    sdk_dir = pocket_root / "tools" / "codecraft" / "assets" / "lua-sdk"
    agent_path = pocket_root / "tools" / "codecraft" / "tools" / "templates" / "__cc_agent.lua"
    modules: dict[str, str] = {}
    for p in sorted(sdk_dir.rglob("*.lua")):
        rel = p.relative_to(sdk_dir).as_posix()
        if rel.startswith("pocket/"):
            continue
        modules[f"sdk/{rel}"] = p.read_text(encoding="utf-8")
    modules["lua/__cc_agent.lua"] = agent_path.read_text(encoding="utf-8")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(modules, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Exported {len(modules)} base CodeCraft SDK modules to {out_path}")


def export_builtin_pocket_apps(pocket_root: Path, out_dir: Path) -> None:
    """Package curated official XIAO Pocket Lua examples as .ccapp for zero-compile simulator preview."""
    pkg_script = pocket_root / "tools" / "codecraft" / "tools" / "package_lua.py"
    examples_root = pocket_root / "tools" / "codecraft" / "examples"
    selected = ("hello-lua", "snake-touch", "imu-indicator")
    out_dir.mkdir(parents=True, exist_ok=True)
    catalog = []
    for name in selected:
        ex_dir = examples_root / name
        if not (ex_dir / "app.json").is_file():
            continue
        manifest = json.loads((ex_dir / "app.json").read_text(encoding="utf-8"))
        out_file = out_dir / f"{name}.ccapp"
        subprocess.run(
            ["python3", str(pkg_script), "--app-dir", str(ex_dir), "--out", str(out_file)],
            check=True,
        )
        catalog.append(
            {
                "id": f"pocket-lua:{name}",
                "appId": manifest.get("id", f"seeed.xiao_pocket.{name}"),
                "title": f"[Lua] {manifest.get('name', name)}",
                "version": manifest.get("version", "0.1.0"),
                "packageUrl": f"./artifacts/pocket-apps/{name}.ccapp",
                "runtime": "pocket_lua",
            }
        )
    (out_dir / "catalog.json").write_text(
        json.dumps({"apps": catalog}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(f"Exported {len(catalog)} built-in Pocket Lua .ccapp examples to {out_dir}")


def build(output: Path, pocket_root: Path, force: bool = False) -> Path:
    pocket_root = pocket_root.expanduser().resolve()
    lua_rt = pocket_root / "components" / "runtimes" / "pocket_lua_runtime"
    pocket_sdk = pocket_root / "components" / "pocket_sdk"
    if not (lua_rt / "src" / "sandbox.c").is_file():
        raise RuntimeError(f"Seeed-XIAO-Pocket-Firmware not found at {pocket_root}")

    cc = find_wasi_clang()
    excluded_lua_files = {"loslib.c", "liolib.c", "loadlib.c", "ldblib.c", "lcorolib.c", "linit.c"}
    lua54_sources = [p for p in sorted((lua_rt / "lua54").glob("*.c")) if p.name not in excluded_lua_files]
    c_sources = [
        *lua54_sources,
        lua_rt / "src" / "sandbox.c",
        pocket_sdk / "src" / "lua_sdk.c",
        POCKET_LUA_DIR / "src" / "pocket_lua_exports.c",
    ]

    h = hashlib.sha256()
    h.update(str(cc).encode())
    h.update(Path(__file__).read_bytes())
    h.update((POCKET_LUA_DIR / "shims" / "esp_timer.h").read_bytes())
    for src in c_sources:
        h.update(str(src).encode())
        h.update(src.read_bytes())
    h.update((pocket_sdk / "src" / "lua_sdk_sources.inc").read_bytes())
    fingerprint = h.hexdigest()

    BUILD_TMP_DIR.mkdir(parents=True, exist_ok=True)
    stamp_path = BUILD_TMP_DIR / "pocket-lua.wasm.stamp.json"
    if not force and output.is_file() and stamp_path.is_file():
        try:
            if json.loads(stamp_path.read_text(encoding="utf-8")).get("fingerprint") == fingerprint:
                print(f"pocket-lua.wasm up to date ({output.stat().st_size} bytes)")
                return output
        except Exception:
            pass

    obj_dir = BUILD_TMP_DIR / "pocket-lua-obj"
    obj_dir.mkdir(parents=True, exist_ok=True)
    output.parent.mkdir(parents=True, exist_ok=True)

    common_includes = [
        "-I", str(POCKET_LUA_DIR / "shims"),
        "-I", str(lua_rt / "include"),
        "-I", str(lua_rt / "lua54"),
        "-I", str(pocket_sdk / "include"),
        "-I", str(pocket_sdk / "src"),
    ]
    common_flags = [
        "--target=wasm32-wasip1",
        "-std=c17",
        "-O2",
        "-mllvm", "-wasm-enable-sjlj",
        "-mbulk-memory",
        "-mnontrapping-fptoint",
        "-ffunction-sections",
        "-fdata-sections",
        "-DLUAI_MAXCCALLS=80",
        "-D_WASI_EMULATED_SIGNAL",
        "-D_WASI_EMULATED_PROCESS_CLOCKS",
        "-include", str(lua_rt / "lua_prefix.h"),
        "-Wno-unused-command-line-argument",
        "-Wno-unused-function",
        "-Wno-misleading-indentation",
    ]

    objects: list[Path] = []
    for src in c_sources:
        obj = obj_dir / (src.stem + "_" + hashlib.sha256(str(src).encode()).hexdigest()[:8] + ".o")
        cmd = [str(cc), *common_flags, *common_includes, "-c", str(src), "-o", str(obj)]
        subprocess.run(cmd, check=True)
        objects.append(obj)

    link_cmd = [
        str(cc),
        "--target=wasm32-wasip1",
        "-mexec-model=reactor",
        "-O2",
        "-Wl,--gc-sections",
        "-Wl,--export-memory",
        "-Wl,--initial-memory=4194304",
        "-Wl,--max-memory=33554432",
        *[str(o) for o in objects],
        "-lsetjmp",
        "-lwasi-emulated-signal",
        "-lwasi-emulated-process-clocks",
        "-lm",
        "-o", str(output),
    ]
    subprocess.run(link_cmd, check=True)

    stamp_path.write_text(
        json.dumps({"fingerprint": fingerprint, "size": output.stat().st_size}, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Built {output} ({output.stat().st_size} bytes)")
    export_codecraft_sdk_json(pocket_root, DEFAULT_SDK_JSON)
    export_builtin_pocket_apps(pocket_root, DEFAULT_POCKET_APPS_DIR)
    return output


def verify(wasm_path: Path, pocket_root: Path) -> None:
    """Package hello-lua and execute init + render inside pocket-lua.wasm via Node."""
    pkg_script = pocket_root / "tools" / "codecraft" / "tools" / "package_lua.py"
    hello_dir = pocket_root / "tools" / "codecraft" / "examples" / "hello-lua"
    out_ccapp = BUILD_TMP_DIR / "hello-lua-verify.ccapp"
    subprocess.run(
        ["python3", str(pkg_script), "--app-dir", str(hello_dir), "--out", str(out_ccapp)],
        check=True,
    )
    node_check = f"""
import fs from 'node:fs';
import zlib from 'node:zlib';

// Read CCLP from hello-lua-verify.ccapp (ZIP) via python helper or simple unzip
const wasmBytes = fs.readFileSync({json.dumps(str(wasm_path))});
const mod = new WebAssembly.Module(wasmBytes);
const wasiStub = new Proxy({{}}, {{ get: () => () => 0 }});
const commits = [];
const logs = [];
let nowMs = 1000;
let inst;
const env = {{
  pocket_lua_now_ms: () => BigInt(nowMs),
  pocket_lua_host_call: (op, reqPtr, reqLen, respPtr, respCap) => {{
    const mem = new Uint8Array(inst.exports.memory.buffer);
    const req = mem.slice(reqPtr, reqPtr + reqLen);
    if (op === 7) {{
      commits.push({{ hint: req[0], bytes: req.slice(1) }});
      if (respCap >= 4) new DataView(inst.exports.memory.buffer, respPtr, 4).setUint32(0, commits.length, true);
      return 4;
    }}
    if (op === 8) {{
      logs.push(new TextDecoder().decode(req.slice(1)));
      return 0;
    }}
    if (op === 9) {{
      if (respCap >= 8) new DataView(inst.exports.memory.buffer, respPtr, 8).setBigUint64(0, BigInt(nowMs), true);
      return 8;
    }}
    return 0;
  }},
}};
inst = new WebAssembly.Instance(mod, {{ wasi_snapshot_preview1: wasiStub, env }});
inst.exports._initialize();

const cclp = fs.readFileSync({json.dumps(str(BUILD_TMP_DIR / 'hello-lua-verify.cclp'))});
const ptr = inst.exports.pl_alloc(cclp.length);
new Uint8Array(inst.exports.memory.buffer, ptr, cclp.length).set(cclp);
const loadRc = inst.exports.pl_load_cclp(ptr, cclp.length);
inst.exports.pl_free(ptr);
if (loadRc !== 0) {{
  const errPtr = inst.exports.pl_last_error_ptr();
  const errLen = inst.exports.pl_last_error_len();
  const err = new TextDecoder().decode(new Uint8Array(inst.exports.memory.buffer, errPtr, errLen));
  throw new Error('pl_load_cclp failed: rc=' + loadRc + ' err=' + err);
}}

// Build CCEV v1 kind=3 display.surface@1 snapshot (480x480)
const cap = new TextEncoder().encode('display.surface@1');
const payload = new Uint8Array(4 + cap.length + 10);
const pdv = new DataView(payload.buffer);
pdv.setUint16(0, cap.length, true);
pdv.setUint16(2, 0, true);
payload.set(cap, 4);
const off = 4 + cap.length;
pdv.setUint32(off, 1, true);
pdv.setUint16(off + 4, 480, true);
pdv.setUint16(off + 6, 480, true);
payload[off + 8] = 1;
payload[off + 9] = 1;

const ev = new Uint8Array(16 + payload.length);
ev.set(new TextEncoder().encode('CCEV'), 0);
const edv = new DataView(ev.buffer);
edv.setUint16(4, 1, true);
edv.setUint16(6, 3, true);
edv.setUint32(8, 0, true);
edv.setUint32(12, payload.length, true);
ev.set(payload, 16);

function callExport(name, bytes) {{
  const nameBytes = new TextEncoder().encode(name + '\\0');
  const np = inst.exports.pl_alloc(nameBytes.length);
  new Uint8Array(inst.exports.memory.buffer, np, nameBytes.length).set(nameBytes);
  let bp = 0;
  if (bytes && bytes.length) {{
    bp = inst.exports.pl_alloc(bytes.length);
    new Uint8Array(inst.exports.memory.buffer, bp, bytes.length).set(bytes);
  }}
  const rc = inst.exports.pl_call(np, bp, bytes ? bytes.length : 0);
  inst.exports.pl_free(np);
  if (bp) inst.exports.pl_free(bp);
  if (rc !== 0) {{
    const ep = inst.exports.pl_last_error_ptr();
    const el = inst.exports.pl_last_error_len();
    throw new Error(name + ' failed rc=' + rc + ' err=' + new TextDecoder().decode(new Uint8Array(inst.exports.memory.buffer, ep, el)));
  }}
}}

callExport('cc_app_init', ev);
callExport('cc_app_render', null);
if (commits.length !== 1 || new TextDecoder().decode(commits[0].bytes.slice(0, 4)) !== 'CCUI') {{
  throw new Error('Expected 1 CCUI commit, got ' + commits.length);
}}
console.log(JSON.stringify({{
  verified: true,
  logs,
  ccuiBytes: commits[0].bytes.length,
  heapUsed: inst.exports.pl_heap_used(),
  heapPeak: inst.exports.pl_heap_peak()
}}));
"""
    import zipfile
    with zipfile.ZipFile(out_ccapp) as zf:
        cclp_name = next(n for n in zf.namelist() if n in ("app.lua.bundle", "app.luap"))
        (BUILD_TMP_DIR / "hello-lua-verify.cclp").write_bytes(zf.read(cclp_name))
    subprocess.run(["node", "--input-type=module", "-e", node_check], check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pocket-root", type=Path, default=DEFAULT_POCKET_ROOT)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args(argv)
    wasm_path = build(args.output, pocket_root=args.pocket_root, force=args.force)
    if args.verify:
        verify(wasm_path, args.pocket_root)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
