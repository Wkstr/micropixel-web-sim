#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Local dev server & Remote-Console-compatible HTTP control bridge for MicroPixel Web Simulator.

Serves the built Web Simulator static bundle with COOP/COEP/CORP headers so SharedArrayBuffer
is active, optionally watches a local Guest App project for hot-reloads, and exposes a local
control API consumed by `tools/micropixel --transport sim`.
"""

from __future__ import annotations

import base64
import hashlib
import json
import mimetypes
import os
import queue
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

WEB_SIM_ROOT = Path(__file__).resolve().parent.parent
WEB_DIST_DIR = WEB_SIM_ROOT / "apps" / "web" / "dist"
ARTIFACTS_ROOT = WEB_SIM_ROOT / "artifacts"
BUILD_ROOT = WEB_SIM_ROOT / "build"

SESSION_FILE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "micropixel" / "sim-session.json"


def _add_isolation_headers(handler: BaseHTTPRequestHandler) -> None:
    handler.send_header("Cross-Origin-Opener-Policy", "same-origin")
    handler.send_header("Cross-Origin-Embedder-Policy", "require-corp")
    handler.send_header("Cross-Origin-Resource-Policy", "same-origin")
    handler.send_header("Cache-Control", "no-store")


class SimBridgeState:
    """Thread-safe shared state between the browser simulator tab and CLI `--transport sim`."""

    def __init__(
        self,
        board: str = "reterminal-d1001",
        project_dir: Path | None = None,
        local_mpxsim: Path | None = None,
        font_pack: Path | None = None,
    ) -> None:
        self.lock = threading.Lock()
        self.board = board
        self.project_dir = project_dir
        self.local_mpxsim = local_mpxsim
        self.font_pack = font_pack
        self.reload_token = 1
        self.last_snapshot: dict[str, Any] = {
            "protocolVersion": 1,
            "sessionId": 0,
            "boardId": board,
            "activeAppId": "",
            "lifecycle": "idle",
            "generation": 0,
            "uptimeMs": 0,
            "lastAppDiagnostic": None,
            "transport": "sim",
        }
        self.logs: list[dict[str, Any]] = []
        self.last_screenshot_png: bytes | None = None
        self.last_screenshot_meta: dict[str, Any] = {"width": 0, "height": 0, "sha256": ""}
        self._pending_commands: queue.Queue[dict[str, Any]] = queue.Queue()
        self._cmd_waiters: dict[str, tuple[threading.Event, dict[str, Any]]] = {}
        self._next_cmd_id = 1

    def enqueue_browser_command(self, cmd_type: str, payload: dict[str, Any], timeout: float = 10.0) -> dict[str, Any]:
        with self.lock:
            cmd_id = f"cmd-{self._next_cmd_id}"
            self._next_cmd_id += 1
            evt = threading.Event()
            box: dict[str, Any] = {}
            self._cmd_waiters[cmd_id] = (evt, box)
        self._pending_commands.put({"id": cmd_id, "type": cmd_type, "payload": payload})
        if not evt.wait(timeout=timeout):
            with self.lock:
                self._cmd_waiters.pop(cmd_id, None)
            return {"ok": False, "error": "Simulator browser tab did not respond in time"}
        return box.get("result", {"ok": True})

    def drain_commands(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        while True:
            try:
                out.append(self._pending_commands.get_nowait())
            except queue.Empty:
                break
        return out

    def resolve_command(self, cmd_id: str, result: dict[str, Any]) -> None:
        with self.lock:
            entry = self._cmd_waiters.pop(cmd_id, None)
        if entry is not None:
            evt, box = entry
            box["result"] = result
            evt.set()

    def update_telemetry(self, body: dict[str, Any]) -> None:
        with self.lock:
            if isinstance(body.get("snapshot"), dict):
                self.last_snapshot = {**body["snapshot"], "transport": "sim"}
            if isinstance(body.get("logs"), list):
                self.logs.extend(body["logs"])
                if len(self.logs) > 2000:
                    self.logs = self.logs[-2000:]
            if isinstance(body.get("screenshotPngBase64"), str):
                raw = base64.b64decode(body["screenshotPngBase64"])
                self.last_screenshot_png = raw
                self.last_screenshot_meta = {
                    "width": int(body.get("width", 0)),
                    "height": int(body.get("height", 0)),
                    "sha256": hashlib.sha256(raw).hexdigest(),
                }

    def query_logs(self, after_sequence: int = 0, source: str = "all", limit: int = 200) -> dict[str, Any]:
        with self.lock:
            filtered = [
                entry
                for entry in self.logs
                if int(entry.get("sequence", 0)) > after_sequence
                and (source == "all" or entry.get("source") == source)
            ]
            has_more = len(filtered) > limit
            sliced = filtered[:limit]
            next_cursor = int(sliced[-1]["sequence"]) if sliced else after_sequence
            return {
                "transport": "sim",
                "entries": sliced,
                "cursor": next_cursor,
                "hasMore": has_more,
                "truncated": False,
            }

    def trigger_reload(self) -> int:
        with self.lock:
            self.reload_token += 1
            token = self.reload_token
        self._pending_commands.put({"id": f"reload-{token}", "type": "reload", "payload": {"token": token}})
        return token


def make_handler_class(state: SimBridgeState, static_root: Path):
    class SimRequestHandler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

        def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
            payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            _add_isolation_headers(self)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def _send_bytes(self, data: bytes, content_type: str, status: int = HTTPStatus.OK) -> None:
            self.send_response(status)
            _add_isolation_headers(self)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            route = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if route == "/api/sim/session.json":
                with state.lock:
                    self._send_json(
                        {
                            "board": state.board,
                            "hasLocalApp": state.local_mpxsim is not None and state.local_mpxsim.is_file(),
                            "localAppUrl": "/api/sim/local-app.mpxsim" if state.local_mpxsim else None,
                            "hasFontPack": state.font_pack is not None and state.font_pack.is_file(),
                            "fontPackUrl": "/api/sim/font-pack" if state.font_pack else None,
                            "reloadToken": state.reload_token,
                        }
                    )
                return

            if route == "/api/sim/local-app.mpxsim":
                if not state.local_mpxsim or not state.local_mpxsim.is_file():
                    self._send_json({"error": "No local app loaded"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_bytes(state.local_mpxsim.read_bytes(), "application/zip")
                return

            if route == "/api/sim/font-pack":
                if not state.font_pack or not state.font_pack.is_file():
                    self._send_json({"error": "No font pack configured"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_bytes(state.font_pack.read_bytes(), "application/octet-stream")
                return

            if route == "/api/sim/status":
                with state.lock:
                    self._send_json(state.last_snapshot)
                return

            if route == "/api/sim/last-error":
                with state.lock:
                    self._send_json(
                        {
                            "transport": "sim",
                            "error": state.last_snapshot.get("lastAppDiagnostic"),
                        }
                    )
                return

            if route == "/api/sim/logs":
                after_seq = int(qs.get("after", ["0"])[0] or "0")
                source = qs.get("source", ["all"])[0]
                limit = int(qs.get("limit", ["200"])[0] or "200")
                self._send_json(state.query_logs(after_seq, source, limit))
                return

            if route == "/api/sim/bridge/poll":
                self._send_json({"commands": state.drain_commands(), "reloadToken": state.reload_token})
                return

            if route == "/api/sim/packager-health":
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                import bundle_packager  # type: ignore[import-not-found]

                self._send_json(bundle_packager.probe_packager_capabilities())
                return

            if route == "/api/sim/screenshot":
                # Ask browser for fresh screenshot if connected, else return last cached PNG
                with state.lock:
                    cached = state.last_screenshot_png
                if cached is not None:
                    self._send_bytes(cached, "image/png")
                    return
                self._send_json({"error": "No screenshot captured yet"}, HTTPStatus.SERVICE_UNAVAILABLE)
                return

            # Static file serving from apps/web/dist
            rel = route.lstrip("/") or "index.html"
            candidate = (static_root / rel).resolve()
            if not candidate.is_relative_to(static_root.resolve()) or not candidate.is_file():
                # Fallback to repo artifacts/ if requested directly
                if rel.startswith("artifacts/"):
                    alt = (ARTIFACTS_ROOT / rel[len("artifacts/") :]).resolve()
                    if alt.is_relative_to(ARTIFACTS_ROOT.resolve()) and alt.is_file():
                        candidate = alt
                    else:
                        self._send_json({"error": f"Not found: {route}"}, HTTPStatus.NOT_FOUND)
                        return
                else:
                    self._send_json({"error": f"Not found: {route}"}, HTTPStatus.NOT_FOUND)
                    return

            ctype, _ = mimetypes.guess_type(str(candidate))
            if candidate.suffix == ".wasm":
                ctype = "application/wasm"
            elif candidate.suffix in (".js", ".mjs"):
                ctype = "application/javascript; charset=utf-8"
            elif candidate.suffix == ".css":
                ctype = "text/css; charset=utf-8"
            elif candidate.suffix == ".svg":
                ctype = "image/svg+xml"
            elif not ctype:
                ctype = "application/octet-stream"
            self._send_bytes(candidate.read_bytes(), ctype)

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            route = parsed.path

            if route == "/api/sim/package-bundle":
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                import bundle_packager  # type: ignore[import-not-found]

                qs = urllib.parse.parse_qs(parsed.query)
                target = (
                    qs.get("target", [""])[0]
                    or self.headers.get("X-MicroPixel-Target", "")
                    or "riscv32-ilp32f"
                ).strip()
                app_id = (qs.get("appId", [""])[0] or self.headers.get("X-MicroPixel-App-Id", "")).strip() or None
                title = (qs.get("title", [""])[0] or self.headers.get("X-MicroPixel-Title", "")).strip() or None
                version = (qs.get("version", [""])[0] or self.headers.get("X-MicroPixel-Version", "")).strip() or None

                length = int(self.headers.get("Content-Length", "0") or "0")
                if length <= 0 or length > bundle_packager.MAX_UPLOAD_BYTES:
                    self._send_json({"error": f"Invalid upload length: {length}"}, HTTPStatus.BAD_REQUEST)
                    return
                raw = self.rfile.read(length)
                try:
                    result = bundle_packager.package_input_to_bundle(
                        raw,
                        target=target,
                        app_id_override=app_id,
                        title_override=title,
                        version_override=version,
                    )
                except bundle_packager.PackagerError as exc:
                    self._send_json({"error": str(exc)}, exc.status)
                    return
                except Exception as exc:
                    self._send_json({"error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                    return

                self.send_response(int(HTTPStatus.OK))
                self._send_coop_headers()
                self.send_header("Content-Type", "application/vnd.micropixel.app")
                self.send_header("Content-Length", str(len(result.bundle_bytes)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-MicroPixel-App-Id", result.app_id)
                self.send_header("X-MicroPixel-Target", result.target)
                self.send_header("X-MicroPixel-Version", result.version)
                self.send_header("X-MicroPixel-Sha256", result.sha256)
                self.end_headers()
                self.wfile.write(result.bundle_bytes)
                return

            body = self._read_json()

            if route == "/api/sim/bridge/telemetry":
                state.update_telemetry(body)
                self._send_json({"ok": True})
                return

            if route == "/api/sim/bridge/respond":
                cmd_id = str(body.get("id", ""))
                state.resolve_command(cmd_id, body.get("result", {"ok": True}))
                self._send_json({"ok": True})
                return

            if route == "/api/sim/input":
                operations = body.get("operations", [])
                res = state.enqueue_browser_command("input", {"operations": operations}, timeout=10.0)
                self._send_json({"status": "succeeded" if res.get("ok", True) else "failed", "result": res, "transport": "sim"})
                return

            if route == "/api/sim/screenshot":
                res = state.enqueue_browser_command("screenshot", {}, timeout=10.0)
                with state.lock:
                    png = state.last_screenshot_png
                    meta = dict(state.last_screenshot_meta)
                if png is not None:
                    self._send_json(
                        {
                            "ok": True,
                            "width": meta["width"],
                            "height": meta["height"],
                            "sha256": meta["sha256"],
                            "pngBase64": base64.b64encode(png).decode("ascii"),
                        }
                    )
                else:
                    self._send_json({"ok": False, "error": res.get("error", "No screenshot available")}, HTTPStatus.SERVICE_UNAVAILABLE)
                return

            if route == "/api/sim/reload":
                token = state.trigger_reload()
                self._send_json({"ok": True, "reloadToken": token})
                return

            self._send_json({"error": f"Unknown route: {route}"}, HTTPStatus.NOT_FOUND)

    return SimRequestHandler


class SimServer:
    """Starts the local HTTP COOP/COEP simulator server and manages session discovery."""

    def __init__(
        self,
        host: str = "127.0.0.1",
        port: int = 4178,
        board: str = "reterminal-d1001",
        project_dir: Path | None = None,
        local_mpxsim: Path | None = None,
        font_pack: Path | None = None,
        static_root: Path | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.static_root = static_root or WEB_DIST_DIR
        self.state = SimBridgeState(board=board, project_dir=project_dir, local_mpxsim=local_mpxsim, font_pack=font_pack)
        handler_cls = make_handler_class(self.state, self.static_root)
        self.httpd = ThreadingHTTPServer((host, port), handler_cls)
        self.actual_port = self.httpd.server_address[1]
        self.url = f"http://{self.host}:{self.actual_port}"

    def write_session_file(self) -> None:
        SESSION_FILE.parent.mkdir(parents=True, exist_ok=True)
        SESSION_FILE.write_text(
            json.dumps(
                {
                    "url": self.url,
                    "pid": os.getpid(),
                    "board": self.state.board,
                    "project": str(self.state.project_dir) if self.state.project_dir else None,
                    "startedAt": time.time(),
                },
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    def clear_session_file(self) -> None:
        try:
            if SESSION_FILE.is_file():
                data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
                if data.get("pid") == os.getpid():
                    SESSION_FILE.unlink()
        except OSError:
            pass

    def serve_forever(self) -> None:
        self.write_session_file()
        try:
            self.httpd.serve_forever()
        finally:
            self.clear_session_file()

    def shutdown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.clear_session_file()


class SimControlClient:
    """HTTP control client used by `tools/micropixel --transport sim`."""

    def __init__(self, base_url: str | None = None, timeout: float = 15.0) -> None:
        self.base_url = (base_url or self.discover_url()).rstrip("/")
        self.timeout = timeout

    @staticmethod
    def discover_url() -> str:
        env_url = os.environ.get("MICROPIXEL_SIM_URL", "").strip()
        if env_url:
            return env_url
        if SESSION_FILE.is_file():
            try:
                data = json.loads(SESSION_FILE.read_text(encoding="utf-8"))
                if isinstance(data.get("url"), str) and data["url"]:
                    return data["url"]
            except (OSError, ValueError):
                pass
        return "http://127.0.0.1:4178"

    def _request_json(self, method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        url = f"{self.base_url}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.URLError as exc:
            raise RuntimeError(
                f"Cannot reach MicroPixel Web Simulator at {self.base_url} (start it with `micropixel sim`): {exc}"
            ) from exc

    def device_status(self) -> dict[str, Any]:
        return self._request_json("GET", "/api/sim/status")

    def last_app_error(self) -> dict[str, Any]:
        return self._request_json("GET", "/api/sim/last-error")

    def read_logs(self, after_sequence: int = 0, source: str = "all", limit: int = 200) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"after": after_sequence, "source": source, "limit": limit})
        return self._request_json("GET", f"/api/sim/logs?{qs}")

    def input_sequence(self, operations: list[dict[str, Any]]) -> dict[str, Any]:
        return self._request_json("POST", "/api/sim/input", {"operations": operations})

    def capture_screenshot(self) -> tuple[bytes, int, int]:
        res = self._request_json("POST", "/api/sim/screenshot", {})
        if not res.get("ok") or not res.get("pngBase64"):
            raise RuntimeError(res.get("error", "Screenshot capture failed"))
        return base64.b64decode(res["pngBase64"]), int(res.get("width", 0)), int(res.get("height", 0))


def run_headless_cli(app_or_project: Path, scenario: Path, out_dir: Path | None = None) -> int:
    """Build project to .mpxsim if needed, then execute Node headless scenario runner."""
    target = app_or_project.resolve()
    if target.is_dir() and (target / "app.json").is_file():
        out_mpxsim = BUILD_ROOT / "apps" / f"{target.name}.mpxsim"
        subprocess.run(
            [
                sys.executable,
                str(WEB_SIM_ROOT / "core" / "build_builtin_apps.py"),
                "--app",
                str(target),
                "--output",
                str(out_mpxsim),
            ],
            check=True,
        )
        target = out_mpxsim

    runner = WEB_SIM_ROOT / "packages" / "cli-headless" / "dist" / "run-scenario.js"
    if not runner.is_file():
        raise RuntimeError(f"Headless runner not built: {runner}. Run `pnpm --dir tools/web-sim run build` first.")
    cmd = ["node", str(runner), "--app", str(target), "--scenario", str(scenario.resolve())]
    if out_dir is not None:
        cmd.extend(["--out", str(out_dir.resolve())])
    return subprocess.run(cmd, check=False).returncode


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Serve MicroPixel Web Simulator locally with COOP/COEP headers.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4178)
    parser.add_argument("--board", default="reterminal-d1001")
    parser.add_argument("--app", type=Path, default=None, help="Optional local .mpxsim or .wasm to auto-load")
    parser.add_argument("--font-pack", type=Path, default=None, help="Optional CJK .ttf/.cbin font pack")
    args = parser.parse_args(argv)

    server = SimServer(
        host=args.host,
        port=args.port,
        board=args.board,
        local_mpxsim=args.app.expanduser().resolve() if args.app else None,
        font_pack=args.font_pack.expanduser().resolve() if args.font_pack else None,
    )
    print(f"MicroPixel Web Simulator serving at {server.url} (COOP/COEP enabled, Ctrl-C to stop)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
