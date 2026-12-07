"""Hands files of this machine's project directories to the server when a person opens them.

An agent names files in its working directory (a screenshot, a screen recording) instead of
uploading them; the server keeps only the names and asks for the bytes the moment somebody opens
one in the panel or the app (``layers/app-agentiz/lib/workerFiles.ts``). This loop is the other
half: every few seconds it asks ``POST /file-fetches/claim`` for what is waiting, reads each file
and streams it back with ``PUT /file-fetches/<id>``, or says why not with ``POST …/fail``.

It runs as a thread of the main process, beside the claim loop and outside any job lease, for the
same reason the usage reporter does: a person looking at a spinner must not wait behind hours of
agent work occupying every slot.

The server sends the directory (``root``, the run's own) and a relative path. The checks here do
not trust either to have been checked: the real path must stay inside the real root after symlinks
are resolved, and repository internals and secrets are never served whatever the path says.
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
from pathlib import Path
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

FILE_FETCH_INTERVAL_SEC = 3.0
#: An older server answers 404 on the claim; asking it every few seconds would be noise.
OLD_SERVER_BACKOFF_SEC = 600.0
UPLOAD_TIMEOUT_SEC = 900.0

_FORBIDDEN_SEGMENT = re.compile(r"^(\.git|\.ssh|\.gnupg|\.aws|\.env(\..*)?|\.netrc|\.npmrc|\.pypirc)$", re.IGNORECASE)


class FileRefused(Exception):
    """A file this worker will not or cannot hand over; the message goes to the person asking."""


def resolve_served_file(root: str, relative: str, max_bytes: int | None = None) -> Path:
    """The file to send, or ``FileRefused`` naming why not."""
    if not root or not os.path.isabs(root):
        raise FileRefused(f"bad directory: {root!r}")
    if not relative or os.path.isabs(relative):
        raise FileRefused(f"bad path: {relative!r}")
    parts = Path(relative).parts
    if ".." in parts or any(_FORBIDDEN_SEGMENT.match(part) for part in parts):
        raise FileRefused(f"{relative}: this path is never served")
    real_root = Path(root).resolve()
    if not real_root.is_dir():
        raise FileRefused(f"directory {root} does not exist on this worker")
    target = (real_root / relative).resolve()
    try:
        inside = target.relative_to(real_root)
    except ValueError:
        raise FileRefused(f"{relative}: leads outside {root}") from None
    if any(_FORBIDDEN_SEGMENT.match(part) for part in inside.parts):
        raise FileRefused(f"{relative}: this path is never served")
    if not target.exists():
        raise FileRefused(f"{relative}: no such file in {root}")
    if not target.is_file():
        raise FileRefused(f"{relative}: not a file")
    size = target.stat().st_size
    if max_bytes and size > max_bytes:
        raise FileRefused(f"{relative}: {size // (1024 * 1024)} MB is over the server's limit of {max_bytes // (1024 * 1024)} MB")
    return target


class FileFetcher:
    """The polling loop. ``api_url``/``token`` are the worker profile's; nothing else is needed."""

    def __init__(self, api_url: str, token: str, interval_sec: float = FILE_FETCH_INTERVAL_SEC,
                 log: Callable[[str], None] | None = None) -> None:
        self._api_url = api_url.rstrip("/")
        self._token = token
        self._interval = max(float(interval_sec), 0.5)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._log = log or (lambda message: print(message, file=sys.stderr, flush=True))

    # ── transport ──────────────────────────────────────────────────────────────────────────

    def _json(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        request = Request(f"{self._api_url}{path}", data=json.dumps(body or {}).encode(), method=method,
                          headers={"Authorization": f"Bearer {self._token}", "Content-Type": "application/json"})
        with urlopen(request, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    def _upload(self, item_id: str, path: Path) -> None:
        size = path.stat().st_size
        with path.open("rb") as handle:
            request = Request(f"{self._api_url}/file-fetches/{item_id}", data=handle, method="PUT", headers={
                "Authorization": f"Bearer {self._token}",
                "Content-Type": "application/octet-stream",
                "Content-Length": str(size),
            })
            with urlopen(request, timeout=UPLOAD_TIMEOUT_SEC) as response:
                response.read()

    # ── one pass ───────────────────────────────────────────────────────────────────────────

    def serve(self, item: dict[str, Any]) -> bool:
        """Hands over one file. Returns True when the bytes went out."""
        item_id = str(item.get("id") or "")
        if not item_id:
            return False
        try:
            target = resolve_served_file(str(item.get("root") or ""), str(item.get("path") or ""),
                                         int(item.get("maxBytes") or 0) or None)
            self._upload(item_id, target)
            return True
        except FileRefused as refusal:
            self._fail(item_id, str(refusal))
        except HTTPError as error:
            # The server refused the bytes (413, a vanished row): say so once, do not retry here —
            # the next person opening the file asks again.
            self._fail(item_id, f"server refused the upload: HTTP {error.code}")
        except (URLError, OSError) as error:
            self._fail(item_id, f"could not read or send the file: {error}")
        return False

    def _fail(self, item_id: str, reason: str) -> None:
        try:
            self._json("POST", f"/file-fetches/{item_id}/fail", {"error": reason[:1000]})
        except Exception as error:  # noqa: BLE001 — the lease runs out and the server re-offers it
            self._log(f"file fetch {item_id}: could not report failure: {error}")

    def run_once(self) -> int:
        """Claims and serves what is waiting. Returns how many files were sent."""
        data = self._json("POST", "/file-fetches/claim", {})
        items = (data or {}).get("items") or []
        return sum(1 for item in items if isinstance(item, dict) and self.serve(item))

    def _loop(self) -> None:
        while not self._stop.is_set():
            delay = self._interval
            try:
                self.run_once()
            except HTTPError as error:
                if error.code == 404:
                    delay = OLD_SERVER_BACKOFF_SEC
                elif error.code not in (502, 503, 504):
                    self._log(f"file fetch: HTTP {error.code}")
            except Exception as error:  # noqa: BLE001 — a network blip must not end the loop
                self._log(f"file fetch: {error}")
                delay = max(delay, 15.0)
            self._stop.wait(delay)

    def start(self) -> "FileFetcher":
        self._thread = threading.Thread(target=self._loop, name="agentiz-file-fetch", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
