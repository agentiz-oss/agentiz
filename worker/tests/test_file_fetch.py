from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

from agentiz_worker.file_fetch import FileFetcher, FileRefused, resolve_served_file


class ResolveTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "project"
        (self.root / "shots").mkdir(parents=True)
        (self.root / "shots" / "a.png").write_bytes(b"png")
        (self.root / ".env").write_text("SECRET=1")
        (self.root / ".git").mkdir()
        (self.root / ".git" / "config").write_text("[core]")
        outside = Path(self.tmp.name) / "outside.txt"
        outside.write_text("private")
        os.symlink(outside, self.root / "shots" / "link.txt")
        os.symlink(self.root / ".env", self.root / "shots" / "env-link")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_serves_a_file_inside_the_directory(self) -> None:
        self.assertEqual(resolve_served_file(str(self.root), "shots/a.png").read_bytes(), b"png")

    def test_refuses_everything_else(self) -> None:
        for bad in ["../outside.txt", "shots/link.txt", ".env", ".git/config", "shots/env-link",
                    "shots/missing.png", "shots", "/etc/passwd", ""]:
            with self.subTest(path=bad), self.assertRaises(FileRefused):
                resolve_served_file(str(self.root), bad)

    def test_refuses_over_the_limit(self) -> None:
        with self.assertRaises(FileRefused):
            resolve_served_file(str(self.root), "shots/a.png", max_bytes=2)


class FakeServer(BaseHTTPRequestHandler):
    queue: list[dict[str, Any]] = []
    received: dict[str, bytes] = {}
    failed: dict[str, str] = {}

    def log_message(self, *_: Any) -> None:  # quiet
        pass

    def _body(self) -> bytes:
        return self.rfile.read(int(self.headers.get("Content-Length") or 0))

    def _reply(self, payload: Any) -> None:
        raw = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self) -> None:  # noqa: N802
        body = self._body()
        assert self.headers["Authorization"] == "Bearer tok"
        if self.path == "/file-fetches/claim":
            items, FakeServer.queue = FakeServer.queue, []
            self._reply({"items": items})
        elif self.path.endswith("/fail"):
            FakeServer.failed[self.path.split("/")[2]] = json.loads(body)["error"]
            self._reply({})

    def do_PUT(self) -> None:  # noqa: N802
        assert self.headers["Content-Type"] == "application/octet-stream"
        FakeServer.received[self.path.split("/")[2]] = self._body()
        self._reply({})


class FetcherTest(unittest.TestCase):
    def test_claims_uploads_and_reports_refusals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "video.mp4").write_bytes(b"\x00\x01video")
            server = HTTPServer(("127.0.0.1", 0), FakeServer)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                FakeServer.queue = [
                    {"id": "ok", "root": str(root), "path": "video.mp4", "maxBytes": 1000},
                    {"id": "gone", "root": str(root), "path": "missing.mp4"},
                    {"id": "secret", "root": str(root), "path": "../../etc/passwd"},
                ]
                fetcher = FileFetcher(f"http://127.0.0.1:{server.server_port}", "tok")
                self.assertEqual(fetcher.run_once(), 1)
                self.assertEqual(FakeServer.received["ok"], b"\x00\x01video")
                self.assertIn("no such file", FakeServer.failed["gone"])
                self.assertIn("never served", FakeServer.failed["secret"])
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
