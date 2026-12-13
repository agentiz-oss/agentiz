from __future__ import annotations

import json
import io
import subprocess
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock
from urllib.error import HTTPError, URLError

from agentiz_worker import harness_usage, main
from agentiz_worker.harness_usage import UsageReporter, claude_access_token


class _FakeResponse:
    def __init__(self, payload: dict) -> None:
        self._body = json.dumps(payload).encode()

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *exc: object) -> None:
        return None


def _fake_urlopen(payload: dict):
    def opener(request, timeout=None):
        return _FakeResponse(payload)
    return opener


class ClaudeTokenTest(unittest.TestCase):
    def _write(self, root: Path, oauth: dict) -> None:
        (root / ".credentials.json").write_text(json.dumps({"claudeAiOauth": oauth}))

    def test_reads_a_live_token(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": " sk-ant-oat-x ", "expiresAt": (time.time() + 3600) * 1000})
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}):
                self.assertEqual(claude_access_token(), "sk-ant-oat-x")

    def test_refreshes_an_expired_token_and_stores_the_result(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r-old", "expiresAt": 1000,
                               "scopes": ["user:inference"], "subscriptionType": "pro"})
            payload = {"access_token": "new", "refresh_token": "r-new", "expires_in": 3600,
                       "scope": "user:inference user:profile"}
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}), \
                    mock.patch.object(harness_usage, "urlopen", _fake_urlopen(payload)):
                self.assertEqual(claude_access_token(), "new")
            stored = json.loads((root / ".credentials.json").read_text())["claudeAiOauth"]
            self.assertEqual(stored["accessToken"], "new")
            # A rotated refresh token must land on disk, or the CLI is logged out.
            self.assertEqual(stored["refreshToken"], "r-new")
            self.assertGreater(stored["expiresAt"] / 1000, time.time())
            self.assertEqual(stored["scopes"], ["user:inference", "user:profile"])
            # Fields the response says nothing about are preserved.
            self.assertEqual(stored["subscriptionType"], "pro")

    def test_a_live_token_is_not_refreshed(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "live", "refreshToken": "r",
                               "expiresAt": (time.time() + 3600) * 1000})
            def explode(*args, **kwargs):
                raise AssertionError("refresh must not be attempted for a live token")
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}), \
                    mock.patch.object(harness_usage, "urlopen", explode):
                self.assertEqual(claude_access_token(), "live")

    def test_a_concurrent_cli_refresh_wins_over_ours(self) -> None:
        """The CLI owns this store: if it refreshed while we were in flight, its result stands."""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r-old", "expiresAt": 1000})

            def cli_refreshes_first(request, timeout=None):
                self._write(root, {"accessToken": "from-cli", "refreshToken": "r-cli",
                                   "expiresAt": (time.time() + 3600) * 1000})
                return _fake_urlopen({"access_token": "ours", "refresh_token": "r-ours",
                                      "expires_in": 3600})(request, timeout=timeout)

            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}), \
                    mock.patch.object(harness_usage, "urlopen", cli_refreshes_first):
                self.assertEqual(claude_access_token(), "from-cli")
            stored = json.loads((root / ".credentials.json").read_text())["claudeAiOauth"]
            self.assertEqual(stored["refreshToken"], "r-cli")

    def test_refresh_can_be_switched_off(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r", "expiresAt": 1000})
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root),
                                                "AGENTIZ_CLAUDE_TOKEN_REFRESH": "0"}):
                self.assertIsNone(claude_access_token())

    def test_missing_or_broken_profile_is_not_an_error(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}):
                self.assertIsNone(claude_access_token())
                (root / ".credentials.json").write_text("{not json")
                self.assertIsNone(claude_access_token())


class _FakeCodexPopen:
    """Enough of Popen for the JSON-RPC collector tests, without a real Codex login."""

    def __init__(self, stdout: str, stderr: str = "", returncode: int | None = None) -> None:
        self.stdin = io.StringIO()
        self.stdout = io.StringIO(stdout)
        self.stderr = io.StringIO(stderr)
        self.returncode = returncode
        self.terminated = False

    def poll(self):
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 0

    def kill(self) -> None:
        self.returncode = -9

    def wait(self, timeout=None) -> int:
        if self.returncode is None:
            self.returncode = 0
        return self.returncode


class CodexUsageTest(unittest.TestCase):
    def test_compatibility_contract_names_the_verified_app_server_version(self) -> None:
        self.assertEqual(harness_usage.CODEX_APP_SERVER_MIN_VERSION, "0.153.4")

    def test_explicit_codex_binary_wins_over_path(self) -> None:
        with mock.patch.dict("os.environ", {harness_usage.CODEX_BIN_ENV: "/srv/codex"}), \
                mock.patch.object(harness_usage.shutil, "which", return_value="/usr/bin/codex"):
            self.assertEqual(harness_usage.codex_cli_path(), "/srv/codex")

    def test_falls_back_to_a_user_install_without_reading_developer_home(self) -> None:
        with TemporaryDirectory() as tmp:
            cli = Path(tmp) / ".local/bin/codex"
            cli.parent.mkdir(parents=True)
            cli.write_text("#!/bin/sh\n")
            cli.chmod(0o755)
            with mock.patch.dict("os.environ", {"HOME": tmp}, clear=False), \
                    mock.patch.object(harness_usage.shutil, "which", return_value=None), \
                    mock.patch.object(harness_usage, "CODEX_BIN_FALLBACKS", ("~/.local/bin/codex",)):
                self.assertEqual(harness_usage.codex_cli_path(), str(cli))

    def test_requests_initialize_then_rate_limits_and_ignores_notifications(self) -> None:
        process = _FakeCodexPopen("\n".join([
            json.dumps({"method": "notice", "params": {"state": "starting"}}),
            json.dumps({"id": 99, "result": {}}),
            json.dumps({"id": 1, "result": {"protocolVersion": 1}}),
            json.dumps({"method": "notice", "params": {"state": "ready"}}),
            json.dumps({"id": 2, "result": {"rateLimits": {"primary": {"usedPercent": 31}}}}),
        ]) + "\n")
        calls: list[list[str]] = []

        def popen(command, **kwargs):
            calls.append(list(command))
            return process

        with mock.patch.object(harness_usage, "codex_cli_path", return_value="/opt/codex"), \
                mock.patch.object(harness_usage.subprocess, "Popen", popen):
            raw = harness_usage.codex_app_server_request()
        self.assertEqual(calls, [["/opt/codex", "app-server", "--stdio"]])
        requests = [json.loads(line) for line in process.stdin.getvalue().splitlines()]
        self.assertEqual([request["method"] for request in requests], ["initialize", "account/rateLimits/read"])
        self.assertEqual(requests[0]["params"]["clientInfo"]["name"], "agentiz-worker")
        self.assertEqual(raw, {"rateLimits": {"primary": {"usedPercent": 31}}})
        self.assertTrue(process.terminated)

    def test_bad_app_server_output_is_a_quiet_absence(self) -> None:
        cases = [
            _FakeCodexPopen("not json\n"),
            _FakeCodexPopen("", returncode=17),
        ]
        for process in cases:
            with self.subTest(returncode=process.returncode), \
                    mock.patch.object(harness_usage, "codex_cli_path", return_value="/opt/codex"), \
                    mock.patch.object(harness_usage.subprocess, "Popen", return_value=process):
                self.assertIsNone(harness_usage.collect_codex())

    def test_app_server_timeout_is_a_quiet_absence(self) -> None:
        # An open pipe with no response models an old/stuck app-server. The configured timeout
        # covers the complete child lifecycle and collect_codex still leaves the claim loop alone.
        process = _FakeCodexPopen("")
        with mock.patch.dict("os.environ", {"AGENTIZ_CODEX_USAGE_TIMEOUT_SEC": "1"}), \
                mock.patch.object(harness_usage, "codex_cli_path", return_value="/opt/codex"), \
                mock.patch.object(harness_usage.subprocess, "Popen", return_value=process):
            self.assertIsNone(harness_usage.collect_codex())
        self.assertTrue(process.terminated)

    def test_missing_binary_does_not_create_a_report(self) -> None:
        sent: list = []
        with mock.patch.object(harness_usage, "codex_cli_path", return_value=None), \
                mock.patch.dict(harness_usage.COLLECTORS, {"codex": harness_usage.collect_codex}, clear=True):
            self.assertEqual(UsageReporter(lambda *args: sent.append(args)).report_once(), 0)
        self.assertEqual(sent, [])

    def test_api_key_regime_does_not_collect_subscription_windows(self) -> None:
        with mock.patch.dict("os.environ", {"OPENAI_API_KEY": "not-a-real-key"}), \
                mock.patch.object(harness_usage, "codex_app_server_request") as request:
            self.assertIsNone(harness_usage.collect_codex())
        request.assert_not_called()


#: What `agy usage --json` really answered on a signed-in machine (trimmed to the fields that
#: matter), and what it answers when nobody is signed in — a sentence, not JSON, and exit 0.
AGY_USAGE_ENVELOPE = {
    "conversation_id": "", "status": "SUCCESS", "response": "Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-20T05:42:15Z\n",
    "num_turns": 0, "usage": {"total_tokens": 0},
    "command": {"name": "usage", "data": {
        "description": "Within each group, models share a weekly limit.",
        "groups": [{"name": "Gemini Models", "buckets": [{
            "id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly",
            "remaining_fraction": 0.979200005531311, "reset_time": "2026-12-20T05:42:15Z",
        }]}],
    }},
}
AGY_SIGNED_OUT_USAGE = "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n"


def _completed(stdout: str = "", returncode: int = 0, stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(["agy"], returncode, stdout, stderr)


class AgyUsageTest(unittest.TestCase):
    def test_sends_the_command_data_block_and_nothing_around_it(self) -> None:
        calls: list[list[str]] = []

        def run(command, **kwargs):
            calls.append(list(command))
            return _completed(json.dumps(AGY_USAGE_ENVELOPE))

        with mock.patch.object(harness_usage, "agy_cli_path", return_value="/opt/agy"), \
                mock.patch.object(harness_usage.subprocess, "run", run):
            raw = harness_usage.collect_agy()
        self.assertEqual(calls, [["/opt/agy", "usage", "--json"]])
        # The worker does not interpret: the groups reach the server as the CLI wrote them.
        self.assertEqual(raw, AGY_USAGE_ENVELOPE["command"]["data"])
        self.assertEqual(raw["groups"][0]["buckets"][0]["remaining_fraction"], 0.979200005531311)

    def test_a_signed_out_cli_is_an_absence_not_a_report(self) -> None:
        # Exit 0 with a sentence: the shape is what has to be checked, not the exit status.
        with mock.patch.object(harness_usage, "agy_cli_path", return_value="/opt/agy"), \
                mock.patch.object(harness_usage.subprocess, "run", return_value=_completed(AGY_SIGNED_OUT_USAGE)):
            self.assertIsNone(harness_usage.collect_agy())

    def test_every_other_bad_answer_is_an_absence_too(self) -> None:
        cases = {
            "failed status": json.dumps({**AGY_USAGE_ENVELOPE, "status": "ERROR"}),
            "no data": json.dumps({"status": "SUCCESS", "command": {"name": "usage"}}),
            "no groups": json.dumps({"status": "SUCCESS", "command": {"data": {"groups": []}}}),
            "not an object": json.dumps(["x"]),
            "empty": "",
        }
        for name, stdout in cases.items():
            with self.subTest(name), mock.patch.object(harness_usage, "agy_cli_path", return_value="/opt/agy"), \
                    mock.patch.object(harness_usage.subprocess, "run", return_value=_completed(stdout)):
                self.assertIsNone(harness_usage.collect_agy())

    def test_a_timeout_or_a_cli_that_cannot_start_never_escapes(self) -> None:
        for error in (subprocess.TimeoutExpired(["agy"], 20), OSError("exec format error")):
            with self.subTest(error=type(error).__name__), \
                    mock.patch.object(harness_usage, "agy_cli_path", return_value="/opt/agy"), \
                    mock.patch.object(harness_usage.subprocess, "run", side_effect=error):
                self.assertIsNone(harness_usage.collect_agy())

    def test_a_machine_without_agy_is_silent(self) -> None:
        # Every worker runs every collector; most have no agy and must not log a line per tick.
        out = io.StringIO()
        with mock.patch.object(harness_usage, "agy_cli_path", return_value=None), \
                mock.patch.object(harness_usage.subprocess, "run") as run, \
                mock.patch("sys.stdout", out):
            self.assertIsNone(harness_usage.collect_agy())
        run.assert_not_called()
        self.assertEqual(out.getvalue(), "")

    def test_explicit_binary_wins_over_path_and_home(self) -> None:
        with mock.patch.dict("os.environ", {harness_usage.AGY_BIN_ENV: "/srv/agy"}), \
                mock.patch.object(harness_usage.shutil, "which", return_value="/usr/bin/agy"):
            self.assertEqual(harness_usage.agy_cli_path(), "/srv/agy")

    def test_falls_back_to_the_home_install_a_service_cannot_see(self) -> None:
        with TemporaryDirectory() as tmp:
            cli = Path(tmp) / ".local/bin/agy"
            cli.parent.mkdir(parents=True)
            cli.write_text("#!/bin/sh\n")
            cli.chmod(0o755)
            with mock.patch.dict("os.environ", {"HOME": tmp}, clear=False), \
                    mock.patch.object(harness_usage.shutil, "which", return_value=None), \
                    mock.patch.object(harness_usage, "AGY_BIN_FALLBACKS", ("~/.local/bin/agy",)):
                self.assertEqual(harness_usage.agy_cli_path(), str(cli))
            with mock.patch.dict("os.environ", {"HOME": tmp + "/nobody"}, clear=False), \
                    mock.patch.object(harness_usage.shutil, "which", return_value=None), \
                    mock.patch.object(harness_usage, "AGY_BIN_FALLBACKS", ("~/.local/bin/agy",)):
                self.assertIsNone(harness_usage.agy_cli_path())


class AgyCredentialTest(unittest.TestCase):
    """`agy login --status` is the one thing that may close a machine's gate — so only its two
    proven answers count, and everything else stays silent (see `agy_credential_state`)."""

    def _state(self, **run_kwargs) -> harness_usage.CredentialState:
        with mock.patch.object(harness_usage, "agy_cli_path", return_value="/opt/agy"), \
                mock.patch.object(harness_usage.subprocess, "run", **run_kwargs):
            return harness_usage.agy_credential_state()

    def test_signed_in_is_ok(self) -> None:
        self.assertEqual(self._state(return_value=_completed("Signed in as someone (Google OAuth).\n")).state, "ok")

    def test_the_documented_signed_out_answer_is_expired(self) -> None:
        state = self._state(return_value=_completed("", 1, "Error: not signed in; run 'agy login' to sign in\n"))
        self.assertEqual(state.state, "expired")

    def test_an_exit_one_with_other_words_is_not_a_logout(self) -> None:
        self.assertEqual(self._state(return_value=_completed("", 1, "Error: could not reach the sign-in server")).state, "unknown")

    def test_an_unexpected_exit_code_is_not_a_logout(self) -> None:
        self.assertEqual(self._state(return_value=_completed("", 2, "not signed in")).state, "unknown")

    def test_a_timeout_is_not_a_logout(self) -> None:
        self.assertEqual(self._state(side_effect=subprocess.TimeoutExpired(["agy"], 20)).state, "unknown")

    def test_no_cli_is_missing_not_expired(self) -> None:
        with mock.patch.object(harness_usage, "agy_cli_path", return_value=None):
            self.assertEqual(harness_usage.agy_credential_state().state, "missing")

    def test_it_is_registered_beside_the_collector(self) -> None:
        self.assertIs(harness_usage.COLLECTORS["agy"], harness_usage.collect_agy)
        self.assertIs(harness_usage.AUTH_PROBES["agy"], harness_usage.agy_credential_state)

    def test_a_signed_out_machine_reports_the_credential_and_no_numbers(self) -> None:
        sent: list[tuple] = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"agy": lambda: None}, clear=True), \
                mock.patch.dict(harness_usage.AUTH_PROBES, {"agy": lambda: harness_usage.CredentialState("expired", "agy is not signed in")}, clear=True):
            reporter = UsageReporter(lambda key, raw, poke=None, auth=None: sent.append((key, raw, auth)))
            self.assertEqual(reporter.report_once(), 1)
        self.assertEqual(sent, [("agy", None, {"state": "expired", "detail": "agy is not signed in"})])

    def test_agy_numbers_travel_verbatim_and_never_trigger_a_poke(self) -> None:
        # The server's `openWindow` is a session-window mechanism; agy's quota is a weekly one, so
        # there is nothing to open and no poker is registered for it.
        data = AGY_USAGE_ENVELOPE["command"]["data"]
        sent: list[tuple] = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"agy": lambda: data}, clear=True):
            reporter = UsageReporter(lambda key, raw, poke=None, auth=None: sent.append((key, raw, poke, auth)) or {"openWindow": True})
            self.assertEqual(reporter.report_once(), 1)
        self.assertEqual(sent, [("agy", data, None, {"state": "ok"})])
        self.assertNotIn("agy", harness_usage.POKERS)


class UsageReporterTest(unittest.TestCase):
    def test_sends_what_the_collector_returned_verbatim(self) -> None:
        raw = {"five_hour": {"utilization": 42, "resets_at": "2026-08-18T12:00:00Z"}}
        sent: list[tuple[str, dict]] = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: raw}, clear=True):
            reporter = UsageReporter(lambda key, payload, poke=None, auth=None: sent.append((key, payload, poke)))
            self.assertEqual(reporter.report_once(), 1)
        # No poke has happened, so the numbers are what they always were; the credential
        # statement rides beside them and is what clears a stale "logged out" on the server.
        self.assertEqual(sent, [("claude", raw, None)])

    def test_a_harness_absent_from_this_machine_reports_nothing(self) -> None:
        sent: list[tuple[str, dict]] = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: None}, clear=True), \
                mock.patch.dict(harness_usage.AUTH_PROBES,
                                {"claude": lambda: harness_usage.CredentialState("missing")}, clear=True):
            self.assertEqual(UsageReporter(lambda key, payload, poke=None, auth=None: sent.append((key, payload))).report_once(), 0)
        self.assertEqual(sent, [])

    def test_claude_and_codex_report_independently_and_codex_never_pokes(self) -> None:
        sent: list[tuple[str, dict]] = []
        with mock.patch.dict(harness_usage.COLLECTORS, {
            "claude": lambda: {"five_hour": {}},
            "codex": lambda: {"rateLimits": {"primary": {"usedPercent": 2}}},
        }, clear=True), mock.patch.dict(harness_usage.POKERS, {"claude": lambda: harness_usage.PokeOutcome(True)}, clear=True):
            self.assertEqual(UsageReporter(lambda key, payload, poke=None, auth=None: sent.append((key, payload)) or {"openWindow": True}).report_once(), 2)
        self.assertEqual([key for key, _payload in sent], ["claude", "claude", "codex"])

    def test_codex_failure_never_escapes_or_sends(self) -> None:
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"codex": lambda: None}, clear=True):
            self.assertEqual(UsageReporter(lambda *args: sent.append(args)).report_once(), 0)
        self.assertEqual(sent, [])

    def test_starting_the_loop_reports_once_immediately(self) -> None:
        """main() starts the thread instead of also calling report_once — one report, not two."""
        sent: list[tuple[str, dict]] = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: {"five_hour": {}}}, clear=True):
            reporter = UsageReporter(lambda key, payload, poke=None, auth=None: sent.append((key, payload)), interval_sec=3600)
            reporter.start()
            for _ in range(50):
                if sent:
                    break
                time.sleep(0.01)
            reporter.stop()
        self.assertEqual(len(sent), 1)

    def test_neither_a_broken_collector_nor_a_failing_send_escapes(self) -> None:
        def explode() -> dict:
            raise OSError("no network")

        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": explode}, clear=True):
            self.assertEqual(UsageReporter(lambda key, payload, poke=None, auth=None: None).report_once(), 0)

        def refuse(key: str, payload: dict, poke: dict | None = None, auth: dict | None = None) -> None:
            raise RuntimeError("HTTP 400")

        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: {"five_hour": {}}}, clear=True):
            self.assertEqual(UsageReporter(refuse).report_once(), 0)


class CredentialStateTest(unittest.TestCase):
    """What the worker is allowed to claim about its own login.

    The asymmetry is the point: `expired` closes that machine's claim gate on the server, so it is
    claimed only where nothing local can recover, while every ambiguity has to read as silence —
    an offline minute must not look like a logout.
    """

    def _write(self, root: Path, oauth: dict) -> None:
        (root / ".credentials.json").write_text(json.dumps({"claudeAiOauth": oauth}))

    def test_a_live_token_is_ok(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "live", "expiresAt": (time.time() + 3600) * 1000})
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}):
                self.assertEqual(harness_usage.claude_credential_state().state, "ok")

    def test_no_credential_store_is_missing_not_expired(self) -> None:
        with TemporaryDirectory() as tmp:
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": tmp}):
                self.assertEqual(harness_usage.claude_credential_state().state, "missing")

    def test_a_rejected_refresh_is_a_logout(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r-dead", "expiresAt": 1000})

            def refuse(request, timeout=None):
                raise HTTPError("https://platform.claude.com/v1/oauth/token", 400, "Bad Request", {},
                                io.BytesIO(b'{"error":"invalid_grant"}'))

            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}), \
                    mock.patch.object(harness_usage, "urlopen", refuse):
                state = harness_usage.claude_credential_state()
        self.assertEqual(state.state, "expired")
        self.assertIn("invalid_grant", state.detail or "")

    def test_an_expired_refresh_token_with_renewal_off_is_still_a_logout(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r", "expiresAt": 1000,
                               "refreshTokenExpiresAt": 2000})
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root),
                                                "AGENTIZ_CLAUDE_TOKEN_REFRESH": "0"}):
                state = harness_usage.claude_credential_state()
        self.assertEqual(state.state, "expired")
        self.assertIn("refresh token expired", state.detail or "")

    def test_a_stale_access_token_with_renewal_off_is_not_a_logout(self) -> None:
        # The CLI renews it the moment it runs, so the machine works; saying "expired" here would
        # gate a healthy worker until somebody noticed.
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r", "expiresAt": 1000,
                               "refreshTokenExpiresAt": (time.time() + 86400) * 1000})
            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root),
                                                "AGENTIZ_CLAUDE_TOKEN_REFRESH": "0"}):
                self.assertEqual(harness_usage.claude_credential_state().state, "unknown")

    def test_an_unreachable_token_endpoint_is_not_a_logout(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._write(root, {"accessToken": "old", "refreshToken": "r", "expiresAt": 1000})

            def offline(request, timeout=None):
                raise URLError("no route to host")

            with mock.patch.dict("os.environ", {"CLAUDE_CONFIG_DIR": str(root)}), \
                    mock.patch.object(harness_usage, "urlopen", offline):
                self.assertEqual(harness_usage.claude_credential_state().state, "unknown")


class CredentialReportingTest(unittest.TestCase):
    """The report shape a logged-out machine sends — the only evidence the server ever gets before
    a pipeline fails on it hours later."""

    def test_a_logged_out_machine_reports_the_credential_with_no_numbers(self) -> None:
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: None}, clear=True), \
                mock.patch.dict(harness_usage.AUTH_PROBES,
                                {"claude": lambda: harness_usage.CredentialState("expired", "refresh token expired")},
                                clear=True):
            reporter = UsageReporter(lambda key, payload, poke=None, auth=None: sent.append((key, payload, auth)))
            self.assertEqual(reporter.report_once(), 1)
        self.assertEqual(sent[0][0], "claude")
        self.assertIsNone(sent[0][1])   # no raw at all: there is nothing to read without a token
        self.assertEqual(sent[0][2], {"state": "expired", "detail": "refresh token expired"})

    def test_numbers_carry_the_proof_that_the_credential_works(self) -> None:
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: {"five_hour": {}}}, clear=True):
            UsageReporter(lambda key, payload, poke=None, auth=None: sent.append((key, payload, auth))).report_once()
        self.assertEqual(sent[0][2], {"state": "ok"})

    def test_an_unsure_probe_says_nothing_at_all(self) -> None:
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: None}, clear=True), \
                mock.patch.dict(harness_usage.AUTH_PROBES,
                                {"claude": lambda: harness_usage.CredentialState("unknown", "offline")}, clear=True):
            self.assertEqual(
                UsageReporter(lambda key, payload, poke=None, auth=None: sent.append(key)).report_once(), 0)
        self.assertEqual(sent, [])

    def test_a_harness_with_no_probe_keeps_reporting_nothing(self) -> None:
        # Codex: its CLI owns its login and we have not proven its failure modes, so a machine
        # that cannot read its numbers stays silent exactly as it did before this existed.
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"codex": lambda: None}, clear=True), \
                mock.patch.dict(harness_usage.AUTH_PROBES, {}, clear=True):
            self.assertEqual(UsageReporter(lambda *args, **kwargs: sent.append(args)).report_once(), 0)
        self.assertEqual(sent, [])


class PokeReportingTest(unittest.TestCase):
    """A poke the server asked for is answered on the next report — otherwise its failure lives in
    this machine's journal and the server goes on believing the request was carried out."""

    def _reporter(self, sent: list, open_window: bool = True) -> UsageReporter:
        def send(key: str, payload: dict, poke: dict | None = None, auth: dict | None = None) -> dict:
            sent.append((key, payload, poke))
            return {"openWindow": open_window}

        return UsageReporter(send)

    def test_a_failed_poke_travels_with_the_following_report(self) -> None:
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: {"five_hour": {}}}, clear=True), \
                mock.patch.dict(harness_usage.POKERS,
                                {"claude": lambda: harness_usage.PokeOutcome(False, "no claude CLI found")},
                                clear=True):
            reporter = self._reporter(sent)
            reporter.report_once()   # asks for the poke, which fails: nothing to re-report yet
            reporter.report_once()   # …so the outcome rides this one
        self.assertIsNone(sent[0][2])
        self.assertEqual(sent[1][2]["ok"], False)
        self.assertEqual(sent[1][2]["error"], "no claude CLI found")
        self.assertTrue(sent[1][2]["at"].endswith("Z"))

    def test_a_successful_poke_is_reported_with_its_own_re_report(self) -> None:
        sent: list = []
        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: {"five_hour": {}}}, clear=True), \
                mock.patch.dict(harness_usage.POKERS, {"claude": lambda: harness_usage.PokeOutcome(True)}, clear=True):
            self._reporter(sent).report_once()
        # The re-report that tells the server "the window you asked for is open" carries the result.
        self.assertEqual(len(sent), 2)
        self.assertEqual(sent[1][2], {"ok": True, "at": sent[1][2]["at"]})

    def test_a_send_that_failed_does_not_lose_the_outcome(self) -> None:
        sent: list = []

        def send(key: str, payload: dict, poke: dict | None = None, auth: dict | None = None) -> dict:
            sent.append((key, payload, poke))
            if len(sent) == 2:
                raise RuntimeError("HTTP 502")
            return {"openWindow": True}

        with mock.patch.dict(harness_usage.COLLECTORS, {"claude": lambda: {"five_hour": {}}}, clear=True), \
                mock.patch.dict(harness_usage.POKERS,
                                {"claude": lambda: harness_usage.PokeOutcome(False, "boom")}, clear=True):
            reporter = UsageReporter(send)
            reporter.report_once()
            reporter.report_once()   # carries the outcome and fails
            reporter.report_once()   # so the outcome is still pending here
        self.assertEqual(sent[1][2]["error"], "boom")
        self.assertEqual(sent[2][2]["error"], "boom")


class ClaudeCliLocationTest(unittest.TestCase):
    """The poke is the only thing the worker runs by bare name, and a service's PATH is not the
    installing shell's — see `claude_cli_path`."""

    def _home_with_cli(self, root: Path) -> Path:
        cli = root / ".local/bin/claude"
        cli.parent.mkdir(parents=True)
        cli.write_text("#!/bin/sh\nexit 0\n")
        cli.chmod(0o755)
        return cli

    def test_path_wins_and_is_what_gets_executed(self) -> None:
        calls: list[list[str]] = []

        def fake_run(command, **kwargs):
            calls.append(list(command))
            return subprocess.CompletedProcess(command, 0, "", "")

        with mock.patch.object(harness_usage.shutil, "which", return_value="/opt/x/bin/claude"), \
                mock.patch.object(harness_usage.subprocess, "run", fake_run):
            self.assertTrue(harness_usage.poke_claude().ok)
        self.assertEqual(calls[0][0], "/opt/x/bin/claude")

    def test_falls_back_to_the_home_install_a_service_cannot_see(self) -> None:
        with TemporaryDirectory() as tmp:
            cli = self._home_with_cli(Path(tmp))
            with mock.patch.dict("os.environ", {"HOME": tmp}, clear=False), \
                    mock.patch.object(harness_usage.shutil, "which", return_value=None), \
                    mock.patch.object(harness_usage, "CLAUDE_BIN_FALLBACKS", ("~/.local/bin/claude",)):
                self.assertEqual(harness_usage.claude_cli_path(), str(cli))

    def test_an_explicit_setting_wins_over_both(self) -> None:
        with mock.patch.dict("os.environ", {harness_usage.CLAUDE_BIN_ENV: "/srv/claude"}), \
                mock.patch.object(harness_usage.shutil, "which", return_value="/usr/bin/claude"):
            self.assertEqual(harness_usage.claude_cli_path(), "/srv/claude")

    def test_a_machine_without_the_cli_refuses_instead_of_raising(self) -> None:
        with TemporaryDirectory() as tmp:
            with mock.patch.dict("os.environ", {"HOME": tmp}, clear=False), \
                    mock.patch.object(harness_usage.shutil, "which", return_value=None), \
                    mock.patch.object(harness_usage, "CLAUDE_BIN_FALLBACKS", ("~/.local/bin/claude",)):
                self.assertIsNone(harness_usage.claude_cli_path())
                outcome = harness_usage.poke_claude()
                self.assertFalse(outcome.ok)
                # The reason is what the server will show; it must name what was looked at.
                self.assertIn("~/.local/bin/claude", outcome.error or "")


class ServiceUnitTest(unittest.TestCase):
    def test_the_unit_names_the_user_bin_directory(self) -> None:
        """`~/.local/bin` is where the CLI installs itself; systemd's own PATH does not have it."""
        value = main.service_path_value()
        self.assertIn(str(Path.home() / ".local/bin"), value.split(":"))
        self.assertIn("/usr/bin", value.split(":"))

    def test_an_exotic_install_is_added_from_the_installing_shell(self) -> None:
        with mock.patch.object(main.shutil, "which", return_value="/opt/mise/shims/claude"):
            self.assertEqual(main.service_path_value().split(":")[0], "/opt/mise/shims")

    def test_codex_install_directory_is_also_preserved(self) -> None:
        def which(command: str):
            return "/opt/codex/bin/codex" if command == "codex" else None
        with mock.patch.object(main.shutil, "which", side_effect=which):
            self.assertEqual(main.service_path_value().split(":")[0], "/opt/codex/bin")

    def test_agy_install_directory_is_also_preserved(self) -> None:
        def which(command: str):
            return "/opt/agy/bin/agy" if command == "agy" else None
        with mock.patch.object(main.shutil, "which", side_effect=which):
            self.assertEqual(main.service_path_value().split(":")[0], "/opt/agy/bin")


if __name__ == "__main__":
    unittest.main()
