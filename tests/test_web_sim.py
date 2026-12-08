#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Standalone unit tests for MicroPixel Web Simulator packaging and local COOP/COEP HTTP bridge."""

from __future__ import annotations

import base64
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.request
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

sys.path.insert(0, str(REPO_ROOT / "core"))
sys.path.insert(0, str(REPO_ROOT / "server"))
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import build_builtin_apps  # type: ignore[import-not-found]
import bundle_packager  # type: ignore[import-not-found]
import sim_bridge  # type: ignore[import-not-found]
import vibe  # type: ignore[import-not-found]


class PrebuiltArtifactsTest(unittest.TestCase):
    def test_prebuilt_core_and_catalog_exist(self) -> None:
        core_wasm = REPO_ROOT / "artifacts" / "micropixel-core.wasm"
        sysui_wasm = REPO_ROOT / "artifacts" / "micropixel-sysui.wasm"
        lang_manifest = REPO_ROOT / "artifacts" / "fonts" / "language-packs.json"
        catalog_path = REPO_ROOT / "artifacts" / "apps" / "catalog.json"
        self.assertTrue(core_wasm.is_file(), f"Missing {core_wasm}")
        self.assertTrue(sysui_wasm.is_file(), f"Missing {sysui_wasm}")
        self.assertTrue(lang_manifest.is_file(), f"Missing {lang_manifest}")
        packs_data = json.loads(lang_manifest.read_text(encoding="utf-8"))
        packs = packs_data.get("packs", [])
        self.assertEqual(len(packs), 5)
        for pack in packs:
            if not pack.get("builtin"):
                pack_file = REPO_ROOT / pack["url"].removeprefix("./")
                self.assertTrue(pack_file.is_file(), f"Missing language pack bundle: {pack_file}")
                self.assertEqual(pack_file.read_bytes()[:8], b"MPXBNDL\x00")
        self.assertTrue(catalog_path.is_file(), f"Missing {catalog_path}")
        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
        app_ids = [item["id"] for item in catalog.get("apps", [])]
        self.assertEqual(len(app_ids), 9)
        self.assertNotIn("font-benchmark", app_ids)
        self.assertNotIn("polygon-benchmark", app_ids)
        for item in catalog["apps"]:
            self.assertTrue(item["packageUrl"].startswith("./artifacts/apps/"))
            pkg_file = REPO_ROOT / item["packageUrl"].removeprefix("./")
            self.assertTrue(pkg_file.is_file(), f"Missing packaged app: {pkg_file}")
            if "coverUrl" in item:
                self.assertTrue(item["coverUrl"].startswith("./artifacts/apps/covers/"))
                cover_file = REPO_ROOT / item["coverUrl"].removeprefix("./")
                self.assertTrue(cover_file.is_file(), f"Missing exported cover: {cover_file}")
        covered = [item for item in catalog["apps"] if "coverUrl" in item]
        self.assertGreaterEqual(len(covered), 8)

    def test_board_profiles_flagship_default(self) -> None:
        data = json.loads(
            (REPO_ROOT / "packages" / "sim-core" / "src" / "boards" / "board-profiles.generated.json").read_text(
                encoding="utf-8"
            )
        )
        self.assertEqual(data["defaultBoardId"], "reterminal-d1001")
        ids = {b["id"] for b in data["boards"]}
        for expected in ("reterminal-d1001", "metalio-claw4", "sensecap-watcher", "esp-mosaico"):
            self.assertIn(expected, ids)


class MpxsimPackagingTest(unittest.TestCase):
    def test_fnv1a32_matches_bundle_builder(self) -> None:
        self.assertEqual(build_builtin_apps.fnv1a32("launch"), 4055382118)

    def test_package_mpxsim_zip_layout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "demo"
            proj.mkdir()
            (proj / "app.json").write_text(
                json.dumps(
                    {
                        "app_id": "local.demo",
                        "version": "1.2.3",
                        "title": "Demo App",
                        "asset_manifest": "assets.json",
                    }
                ),
                encoding="utf-8",
            )
            (proj / "icon.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
            (proj / "assets.json").write_text(
                json.dumps({"assets": [{"name": "launch", "path": "icon.png", "format": "png"}]}),
                encoding="utf-8",
            )
            fake_wasm = Path(tmp) / "demo.wasm"
            fake_wasm.write_bytes(b"\x00asm\x01\x00\x00\x00")
            dest = Path(tmp) / "demo.mpxsim"

            covers_dir = Path(tmp) / "covers"
            info = build_builtin_apps.package_mpxsim(proj, fake_wasm, dest, covers_dir=covers_dir)
            self.assertEqual(info["appId"], "local.demo")
            self.assertEqual(info["coverUrl"], "./artifacts/apps/covers/demo.png")
            self.assertTrue((covers_dir / "demo.png").is_file())
            self.assertTrue(dest.is_file())
            with zipfile.ZipFile(dest, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("manifest.json", names)
                self.assertIn("app.wasm", names)
                self.assertIn("assets/icon.png", names)
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                self.assertEqual(manifest["assets"][0]["id"], 4055382118)


class SimBridgeHttpTest(unittest.TestCase):
    def test_coop_coep_headers_and_control_client_roundtrip(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            static_dir = Path(tmp) / "dist"
            static_dir.mkdir()
            (static_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")

            server = sim_bridge.SimServer(host="127.0.0.1", port=0, board="reterminal-d1001", static_root=static_dir)
            thread = threading.Thread(target=server.httpd.serve_forever, daemon=True)
            thread.start()
            try:
                with urllib.request.urlopen(f"{server.url}/index.html", timeout=5) as resp:
                    self.assertEqual(resp.headers.get("Cross-Origin-Opener-Policy"), "same-origin")
                    self.assertEqual(resp.headers.get("Cross-Origin-Embedder-Policy"), "require-corp")

                fake_png = b"\x89PNG\r\n\x1a\nTEST"
                server.state.update_telemetry(
                    {
                        "snapshot": {
                            "protocolVersion": 1,
                            "sessionId": 42,
                            "boardId": "reterminal-d1001",
                            "activeAppId": "micropixel.snake",
                            "lifecycle": "running",
                            "generation": 3,
                            "uptimeMs": 1234,
                            "lastAppDiagnostic": {"code": "none", "detail": "ok"},
                        },
                        "logs": [{"sequence": 1, "source": "app", "level": 1, "message": "hello sim"}],
                        "screenshotPngBase64": base64.b64encode(fake_png).decode("ascii"),
                        "width": 800,
                        "height": 1280,
                    }
                )

                client = sim_bridge.SimControlClient(base_url=server.url, timeout=5)
                status = client.device_status()
                self.assertEqual(status["boardId"], "reterminal-d1001")
                self.assertEqual(status["activeAppId"], "micropixel.snake")
                self.assertEqual(status["transport"], "sim")

                err = client.last_app_error()
                self.assertEqual(err["error"]["code"], "none")

                logs = client.read_logs(after_sequence=0, source="app")
                self.assertEqual(len(logs["entries"]), 1)
                self.assertEqual(logs["entries"][0]["message"], "hello sim")
            finally:
                server.shutdown()


class BundlePackagerTest(unittest.TestCase):
    def test_mpxsim_to_mpxbndl_and_http_cors_roundtrip(self) -> None:
        blocks_mpxsim = REPO_ROOT / "artifacts" / "apps" / "blocks.mpxsim"
        self.assertTrue(blocks_mpxsim.is_file())
        raw_mpxsim = blocks_mpxsim.read_bytes()

        with tempfile.TemporaryDirectory() as tmp:
            # Create a deterministic fake wamrc executable to verify exact CLI plumbing and MPXBNDL output
            fake_wamrc = Path(tmp) / "fake-wamrc.sh"
            fake_wamrc.write_text(
                "#!/bin/sh\n"
                "if [ \"$1\" = \"--version\" ]; then echo 'wamrc 2.4.3'; exit 0; fi\n"
                "out=''\n"
                "while [ $# -gt 0 ]; do\n"
                "  if [ \"$1\" = \"-o\" ]; then out=\"$2\"; shift 2; else shift; fi\n"
                "done\n"
                "printf '\\000aot\\001\\000\\000\\000MOCKAOTDATA' > \"$out\"\n",
                encoding="utf-8",
            )
            fake_wamrc.chmod(0o755)

            res = bundle_packager.package_input_to_bundle(
                raw_mpxsim,
                target="riscv32-ilp32f",
                wamrc_path=str(fake_wamrc),
            )
            self.assertEqual(res.app_id, "micropixel.blocks")
            self.assertEqual(res.target, "riscv32-ilp32f")
            self.assertEqual(res.bundle_bytes[:8], b"MPXBNDL\x00")
            self.assertEqual(len(res.bundle_bytes) % (64 * 1024), 0)

            # Verify standalone HTTP server health + package CORS/CORP headers
            old_wamrc = os.environ.get("WAMRC")
            os.environ["WAMRC"] = str(fake_wamrc)
            httpd = bundle_packager.create_packager_server(host="127.0.0.1", port=0)
            port = httpd.server_address[1]
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/v1/health", timeout=5) as resp:
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
                    self.assertEqual(resp.headers.get("Cross-Origin-Resource-Policy"), "cross-origin")
                    health = json.loads(resp.read().decode("utf-8"))
                    self.assertTrue(health["ok"])
                    self.assertIn("riscv32-ilp32f", health["targets"])

                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/v1/package?target=riscv32-ilp32f",
                    data=raw_mpxsim,
                    method="POST",
                    headers={"Content-Type": "application/octet-stream"},
                )
                with urllib.request.urlopen(req, timeout=10) as resp:
                    self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "*")
                    self.assertEqual(resp.headers.get("Cross-Origin-Resource-Policy"), "cross-origin")
                    self.assertEqual(resp.headers.get("X-MicroPixel-App-Id"), "micropixel.blocks")
                    self.assertEqual(resp.headers.get("X-MicroPixel-Target"), "riscv32-ilp32f")
                    body = resp.read()
                    self.assertEqual(body[:8], b"MPXBNDL\x00")
            finally:
                httpd.shutdown()
                httpd.server_close()
                if old_wamrc is None:
                    os.environ.pop("WAMRC", None)
                else:
                    os.environ["WAMRC"] = old_wamrc


class VibeCliAndWatcherTest(unittest.TestCase):
    def test_vibe_sdk_reference_boards(self) -> None:
        text = vibe.read_sdk_reference("boards")
        self.assertIn("reterminal-d1001", text)
        self.assertIn("esp-mosaico", text)
        self.assertIn("safe_inset_left", text)

    def test_project_file_snapshot_ignores_build_artifacts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "sample"
            (proj / "src").mkdir(parents=True)
            (proj / "build").mkdir(parents=True)
            (proj / "app.json").write_text('{"app_id":"local.sample"}', encoding="utf-8")
            (proj / "src" / "main.cpp").write_text("int main() { return 0; }", encoding="utf-8")
            (proj / "build" / "ignore.cpp").write_text("// ignored", encoding="utf-8")

            snap = sim_bridge.snapshot_project_files(proj)
            self.assertIn("app.json", snap)
            self.assertIn("src/main.cpp", snap)
            self.assertNotIn("build/ignore.cpp", snap)

    def test_bridge_health_and_board_endpoints(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            static_dir = Path(tmp) / "dist"
            static_dir.mkdir()
            (static_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")
            server = sim_bridge.SimServer(host="127.0.0.1", port=0, board="reterminal-d1001", static_root=static_dir)
            thread = threading.Thread(target=server.httpd.serve_forever, daemon=True)
            thread.start()
            try:
                client = sim_bridge.SimControlClient(base_url=server.url, timeout=5)
                h = client.health()
                self.assertTrue(h["ok"])
                self.assertEqual(h["board"], "reterminal-d1001")
                self.assertFalse(h["browserConnected"])

                sw = client.switch_board("metalio-claw4")
                self.assertTrue(sw["ok"])
                self.assertEqual(client.health()["board"], "metalio-claw4")
                self.assertTrue(client.health()["serverId"])
            finally:
                server.shutdown()

    def test_cjk_font_pack_autodetect_and_session_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            ascii_proj = Path(tmp) / "ascii-app"
            (ascii_proj / "src").mkdir(parents=True)
            (ascii_proj / "app.json").write_text('{"app_id":"local.ascii","title":"Hello"}', encoding="utf-8")
            (ascii_proj / "src" / "main.cpp").write_text('const char* s = "Hello";', encoding="utf-8")
            self.assertIsNone(sim_bridge._detect_default_cjk_font_pack(ascii_proj, "Hello"))

            zh_proj = Path(tmp) / "zh-app"
            (zh_proj / "src").mkdir(parents=True)
            (zh_proj / "app.json").write_text('{"app_id":"local.zh","title":"微光温室"}', encoding="utf-8")
            detected = sim_bridge._detect_default_cjk_font_pack(zh_proj, "微光温室")
            self.assertIsNotNone(detected)
            assert detected is not None
            self.assertTrue(detected.name.endswith("zh-cn.bundle.bin"))

            static_dir = Path(tmp) / "dist"
            static_dir.mkdir()
            (static_dir / "index.html").write_text("<html>ok</html>", encoding="utf-8")
            blocks = REPO_ROOT / "artifacts" / "apps" / "blocks.mpxsim"
            server = sim_bridge.SimServer(
                host="127.0.0.1",
                port=0,
                board="reterminal-d1001",
                local_mpxsim=blocks,
                static_root=static_dir,
            )
            thread = threading.Thread(target=server.httpd.serve_forever, daemon=True)
            thread.start()
            try:
                with urllib.request.urlopen(f"{server.url}/api/sim/session.json", timeout=5) as resp:
                    sess = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(sess["serverId"])
                self.assertTrue(sess["hasLocalApp"])
                self.assertEqual(len(sess["localAppSha256"]), 64)
                with urllib.request.urlopen(f"{server.url}/api/sim/bridge/poll", timeout=5) as resp:
                    poll = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(poll["serverId"], sess["serverId"])
                self.assertEqual(poll["localAppSha256"], sess["localAppSha256"])
            finally:
                server.shutdown()

    def test_lua_zero_compile_init_pack_and_headless_preview(self) -> None:
        lua_doc = vibe.read_sdk_reference("lua")
        self.assertIn("Pocket Lua 5.4.9", lua_doc)
        self.assertIn("codecraft", lua_doc)

        with tempfile.TemporaryDirectory() as tmp:
            proj = Path(tmp) / "vibe-lua-demo"
            init_res = sim_bridge.init_lua_project(proj, app_id="local.vibe_demo", title="Vibe Lua", surface="portrait")
            self.assertTrue(init_res["ok"])
            self.assertEqual(init_res["runtime"], "lua")
            self.assertTrue(sim_bridge.is_lua_project(proj))

            snap = sim_bridge.snapshot_project_files(proj)
            self.assertIn("app.json", snap)
            self.assertIn("lua/main.lua", snap)

            out_ccapp = Path(tmp) / "vibe-lua-demo.ccapp"
            pack_res = sim_bridge.build_project_to_mpxsim(proj, output_path=out_ccapp)
            self.assertTrue(pack_res["ok"], pack_res)
            self.assertEqual(pack_res["runtime"], "lua")
            self.assertEqual(pack_res["packageFormat"], "ccapp")
            self.assertTrue(out_ccapp.is_file())

            hl_initial = vibe.capture_headless_screenshot(out_ccapp, board="reterminal-d1001", wait_ms=100)
            self.assertTrue(hl_initial["ok"], hl_initial)
            self.assertEqual(hl_initial["width"], 800)
            self.assertEqual(hl_initial["height"], 1280)

            hl_tapped = vibe.capture_headless_screenshot(
                out_ccapp,
                board="reterminal-d1001",
                wait_ms=100,
                operations=[{"type": "tap", "x": 400, "y": 500}],
            )
            self.assertTrue(hl_tapped["ok"], hl_tapped)
            self.assertNotEqual(hl_initial["sha256"], hl_tapped["sha256"])


if __name__ == "__main__":
    unittest.main()
