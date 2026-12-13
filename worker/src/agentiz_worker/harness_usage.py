"""Usage telemetry of the harnesses installed on this machine.

Agentiz cannot pull these numbers: a Claude subscription's usage lives behind an OAuth token that
only exists on the worker's disk, so the server declares no `refresh()` for it and waits for a
push instead (see `app-agentiz-claude-limits`). This module is that push — one collector per
harness key, a report right after registration and one every `USAGE_REPORT_INTERVAL_SEC` after.

The worker deliberately **does not interpret** what it collects. Window names, percentages and
reset moments are provider vocabulary and belong to the server's provider layer, which the report
reaches as an opaque `raw` payload; a harness that changes its shape is then fixed in one place
and this file keeps working. Everything here is best-effort: a missing credential, an offline API
or a shape nobody recognizes must never touch the claim loop, so every failure is one warning
line and the next tick tries again.
"""

from __future__ import annotations

import json
import os
import queue
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

#: Default cadence of the reports. Fast enough that a 5-hour window's percentage is never badly
#: stale, slow enough to be invisible next to the 2-second claim poll.
USAGE_REPORT_INTERVAL_SEC = 120
#: The usage endpoint of the OAuth (subscription) regime, and the beta header it requires.
CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CLAUDE_OAUTH_BETA = "oauth-2025-04-20"
USAGE_HTTP_TIMEOUT_SEC = 20
# The Codex CLI owns both authentication and the account endpoint.  This is deliberately a
# separate timeout from Claude's HTTP request: it covers starting app-server, the JSON-RPC
# handshake, the read and shutting the child down.
CODEX_USAGE_TIMEOUT_SEC = 20
# Earliest CLI whose app-server response shape this worker has verified. Older clients are allowed
# to fail gracefully (rather than being guessed at); package pinning belongs to the CLI installer.
CODEX_APP_SERVER_MIN_VERSION = "0.153.4"
#: Token endpoint and public client id of Claude Code's own OAuth app, as the CLI itself uses
#: them. Refreshing with any other client id is rejected.
CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
#: The token endpoint answers 403 to an unrecognized client, so identify as the CLI whose
#: credential this is — a bare urllib User-Agent is refused before the body is even looked at.
CLAUDE_TOKEN_USER_AGENT = "claude-cli/2.1.196 (external, cli)"
#: Refresh this long before the token actually expires, so a report is never sent with a
#: credential that dies mid-flight.
TOKEN_EXPIRY_SKEW_SEC = 60


def claude_config_dir() -> Path:
    """Where Claude Code keeps its profile — `CLAUDE_CONFIG_DIR` wins, as it does for the CLI."""
    override = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    return Path(override).expanduser() if override else Path.home() / ".claude"


def claude_credentials_path() -> Path:
    return claude_config_dir() / ".credentials.json"


def _read_claude_oauth() -> dict[str, Any] | None:
    """The `claudeAiOauth` block of the credential store, or None if unreadable."""
    try:
        data = json.loads(claude_credentials_path().read_text())
    except (OSError, json.JSONDecodeError):
        return None
    oauth = data.get("claudeAiOauth") if isinstance(data, dict) else None
    return oauth if isinstance(oauth, dict) else None


def _is_expired(oauth: dict[str, Any]) -> bool:
    """True when the access token is gone or about to be. `expiresAt` is epoch milliseconds."""
    expires_at = oauth.get("expiresAt")
    if not isinstance(expires_at, (int, float)):
        return False
    return expires_at / 1000 <= time.time() + TOKEN_EXPIRY_SKEW_SEC


def _persist_refreshed_token(payload: dict[str, Any], used_refresh_token: str) -> str | None:
    """Writes a refresh result back into the store the CLI owns, or gives up quietly.

    Two things make this safe to do next to a running CLI. It is a compare-and-swap: the file is
    re-read at the last moment and the write is abandoned if the stored refresh token is no
    longer the one this refresh consumed — that means the CLI refreshed first, and its result is
    the newer one. And the write is atomic (`os.replace` of a 0600 temp file in the same
    directory), so a reader never sees a half-written credential store.
    """
    token = payload.get("access_token")
    if not isinstance(token, str) or not token.strip():
        return None
    path = claude_credentials_path()
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return None
    oauth = data.get("claudeAiOauth") if isinstance(data, dict) else None
    if not isinstance(oauth, dict) or oauth.get("refreshToken") != used_refresh_token:
        return None

    oauth["accessToken"] = token.strip()
    # The server may rotate the refresh token; losing the rotated one would log the CLI out.
    if isinstance(payload.get("refresh_token"), str) and payload["refresh_token"].strip():
        oauth["refreshToken"] = payload["refresh_token"].strip()
    if isinstance(payload.get("expires_in"), (int, float)):
        oauth["expiresAt"] = int((time.time() + float(payload["expires_in"])) * 1000)
    if isinstance(payload.get("scope"), str) and payload["scope"].strip():
        oauth["scopes"] = payload["scope"].split()
    if isinstance(payload.get("refresh_token_expires_in"), (int, float)):
        oauth["refreshTokenExpiresAt"] = int((time.time() + float(payload["refresh_token_expires_in"])) * 1000)

    temporary = path.with_name(f"{path.name}.agentiz-{os.getpid()}")
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as handle:
            json.dump(data, handle)
        os.replace(temporary, path)
    except OSError:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        return None
    return oauth["accessToken"]


def refresh_claude_token(oauth: dict[str, Any]) -> str | None:
    """Exchanges the stored refresh token for a live access token, and stores the result.

    The CLI only refreshes when it is about to call the API, so a machine that runs no agent for
    a while sits on a dead token — exactly the stretch where the operator most wants to know how
    much of the subscription is left. Reporting therefore renews the credential itself, using
    Claude Code's own token endpoint and public client id, and hands the renewed one back to the
    CLI through the shared store.
    """
    if os.environ.get("AGENTIZ_CLAUDE_TOKEN_REFRESH", "").lower() in {"0", "false", "off"}:
        return None
    refresh_token = oauth.get("refreshToken")
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        return None
    scopes = oauth.get("scopes")
    body = {
        "grant_type": "refresh_token",
        "refresh_token": refresh_token.strip(),
        "client_id": CLAUDE_CLIENT_ID,
    }
    if isinstance(scopes, list) and scopes:
        body["scope"] = " ".join(str(scope) for scope in scopes)
    request = Request(CLAUDE_TOKEN_URL, data=json.dumps(body).encode(), method="POST", headers={
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": CLAUDE_TOKEN_USER_AGENT,
    })
    with urlopen(request, timeout=USAGE_HTTP_TIMEOUT_SEC) as response:
        payload = json.loads(response.read() or b"{}")
    if not isinstance(payload, dict):
        return None
    return _persist_refreshed_token(payload, refresh_token.strip())


@dataclass(frozen=True)
class CredentialState:
    """What the worker can honestly say about its own credential for one harness.

    Four states and only two of them are ever reported. ``ok`` and ``expired`` are statements the
    server acts on — the second closes that machine's claim gate until a person logs in — so
    ``expired`` is claimed only where nothing local can recover: the token endpoint itself
    rejected the refresh, or there is no usable refresh token left at all. ``missing`` means this
    machine simply does not run the harness under a subscription, and ``unknown`` covers every
    ambiguity (no network, renewal switched off) — both are silence, because reporting a guess
    would stop a fleet that is merely offline for a minute.
    """

    state: str
    detail: str | None = None


def _epoch_ms_passed(value: Any) -> bool:
    return isinstance(value, (int, float)) and value / 1000 <= time.time()


def _moment(value: Any) -> str:
    """A stored epoch-ms field as a short UTC stamp, for a one-line diagnosis."""
    if not isinstance(value, (int, float)):
        return "unknown"
    return datetime.fromtimestamp(value / 1000, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def _http_error_reason(error: HTTPError) -> str:
    """The token endpoint's own error code, when the body carries one. Never the body itself —
    a credential response is not something to copy into a server-side column."""
    try:
        payload = json.loads(error.read() or b"{}")
    except Exception:  # noqa: BLE001 - a diagnosis must not raise on a diagnosis
        return ""
    code = payload.get("error") if isinstance(payload, dict) else None
    return str(code)[:60] if isinstance(code, str) else ""


def claude_credential_state() -> CredentialState:
    """Whether Claude Code on this machine can still authenticate.

    Called only when the usage collector produced nothing: with no live token there are no
    numbers to read, and this is the one thing a logged-out machine can still tell the server —
    which is the whole point, since otherwise the first evidence is a pipeline failing hours
    later with a message nobody connects to a login.
    """
    oauth = _read_claude_oauth()
    if oauth is None:
        return CredentialState("missing", "no credential store on this machine")
    try:
        token = claude_access_token()
    except HTTPError as error:
        if 400 <= error.code < 500:
            reason = _http_error_reason(error)
            return CredentialState("expired", f"token refresh rejected ({error.code}{f': {reason}' if reason else ''})")
        return CredentialState("unknown", f"token endpoint answered {error.code}")
    except (URLError, OSError, ValueError) as error:
        # Unreachable endpoint, unreadable file: not a logout, and must never be reported as one.
        return CredentialState("unknown", f"could not check: {error.__class__.__name__}")
    if token:
        return CredentialState("ok")
    refresh_token = oauth.get("refreshToken")
    if not isinstance(refresh_token, str) or not refresh_token.strip():
        return CredentialState("expired", "no refresh token stored — this machine was never logged in")
    if _epoch_ms_passed(oauth.get("refreshTokenExpiresAt")):
        return CredentialState("expired", f"refresh token expired {_moment(oauth.get('refreshTokenExpiresAt'))}")
    # An expired access token with a live refresh token and renewal switched off
    # (AGENTIZ_CLAUDE_TOKEN_REFRESH=0): the CLI still renews it when it runs, so this is not a
    # logout and saying it were would gate a perfectly working machine.
    return CredentialState("unknown", "access token expired and renewal is disabled here")


def claude_access_token() -> str | None:
    """A live OAuth access token for the subscription, refreshing it first if it has expired."""
    oauth = _read_claude_oauth()
    if oauth is None:
        return None
    token = oauth.get("accessToken")
    has_token = isinstance(token, str) and bool(token.strip())
    if has_token and not _is_expired(oauth):
        return token.strip()
    refreshed = refresh_claude_token(oauth)
    if refreshed:
        return refreshed
    # A refresh that produced nothing usually means the CLI refreshed concurrently; its result is
    # on disk, so re-read once before giving up.
    current = _read_claude_oauth()
    if current is not None and not _is_expired(current):
        token = current.get("accessToken")
        if isinstance(token, str) and token.strip():
            return token.strip()
    return None


def collect_claude() -> dict[str, Any] | None:
    """Claude's usage windows as the endpoint returns them, or None if unavailable here."""
    token = claude_access_token()
    if not token:
        return None
    request = Request(CLAUDE_USAGE_URL, headers={
        "Authorization": f"Bearer {token}",
        "anthropic-beta": CLAUDE_OAUTH_BETA,
        "Accept": "application/json",
    })
    with urlopen(request, timeout=USAGE_HTTP_TIMEOUT_SEC) as response:
        payload = json.loads(response.read() or b"{}")
    return payload if isinstance(payload, dict) else None


#: Explicit location of the Codex CLI.  A daemon's PATH is often smaller than the shell's.
CODEX_BIN_ENV = "AGENTIZ_CODEX_BIN"
CODEX_BIN_FALLBACKS = (
    "~/.local/bin/codex",
    "~/bin/codex",
    "/usr/local/bin/codex",
    "/opt/homebrew/bin/codex",
)


def codex_cli_path() -> str | None:
    """Absolute path of the Codex CLI, or None when it is not installed for this worker user."""
    override = os.environ.get(CODEX_BIN_ENV, "").strip()
    if override:
        return override
    found = shutil.which("codex")
    if found:
        return found
    for candidate in CODEX_BIN_FALLBACKS:
        path = Path(candidate).expanduser()
        if os.access(path, os.X_OK):
            return str(path)
    return None


class CodexUsageError(RuntimeError):
    """A deliberately short, credential-free app-server failure description."""


def _codex_usage_timeout() -> float:
    """Configured whole-lifecycle timeout, constrained so a bad environment cannot hang a worker."""
    try:
        configured = float(os.environ.get("AGENTIZ_CODEX_USAGE_TIMEOUT_SEC", CODEX_USAGE_TIMEOUT_SEC))
    except ValueError:
        configured = CODEX_USAGE_TIMEOUT_SEC
    return min(max(configured, 1), 60)


def _codex_client_version() -> str:
    """The app-server protocol asks for a client version; avoid importing main (it imports us)."""
    try:
        from importlib.metadata import version
        return version("agentiz-worker")
    except Exception:  # editable source trees and stripped release images both have no metadata
        return "unknown"


def codex_app_server_request() -> dict[str, Any]:
    """Read Codex rate limits through its public app-server JSON-RPC surface.

    The CLI remains the only process that sees its credential store.  stdout and stderr are read
    concurrently because waiting on stderr first can deadlock a chatty child; only matching JSON-
    RPC ids are accepted, so ordinary app-server notifications cannot shift the protocol.
    """
    cli = codex_cli_path()
    if cli is None:
        raise CodexUsageError("no codex CLI found")
    deadline = time.monotonic() + _codex_usage_timeout()
    process: subprocess.Popen[str] | None = None
    output: queue.Queue[tuple[str, str | None]] = queue.Queue()

    def read_pipe(name: str, stream: Any) -> None:
        try:
            for line in iter(stream.readline, ""):
                output.put((name, line))
        except Exception:
            # A process teardown can close a pipe beneath the reader. The exit status below is
            # the useful diagnosis; never print what might have been an auth response.
            return
        finally:
            output.put((name, None))

    def remaining() -> float:
        return deadline - time.monotonic()

    def wait_for_response(request_id: int) -> dict[str, Any]:
        while True:
            wait = remaining()
            if wait <= 0:
                raise CodexUsageError("app-server timed out")
            try:
                source, line = output.get(timeout=wait)
            except queue.Empty as error:
                raise CodexUsageError("app-server timed out") from error
            if line is None:
                if source == "stdout" and process is not None and process.poll() is not None:
                    raise CodexUsageError(f"app-server exited {process.returncode}")
                continue
            if source != "stdout":
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError as error:
                raise CodexUsageError("malformed app-server JSON") from error
            if not isinstance(message, dict) or message.get("id") != request_id:
                continue
            result = message.get("result")
            if not isinstance(result, dict):
                raise CodexUsageError(f"app-server rejected request {request_id}")
            return result

    try:
        try:
            process = subprocess.Popen(
                [cli, "app-server", "--stdio"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, text=True, bufsize=1,
            )
        except OSError as error:
            raise CodexUsageError(f"could not start app-server: {error.__class__.__name__}") from error
        if process.stdin is None or process.stdout is None or process.stderr is None:
            raise CodexUsageError("app-server pipes unavailable")
        threading.Thread(target=read_pipe, args=("stdout", process.stdout), daemon=True).start()
        threading.Thread(target=read_pipe, args=("stderr", process.stderr), daemon=True).start()
        initialize = {"id": 1, "method": "initialize", "params": {
            "clientInfo": {"name": "agentiz-worker", "version": _codex_client_version()},
        }}
        process.stdin.write(json.dumps(initialize) + "\n")
        process.stdin.flush()
        wait_for_response(1)
        process.stdin.write(json.dumps({"id": 2, "method": "account/rateLimits/read"}) + "\n")
        process.stdin.flush()
        result = wait_for_response(2)
        if not isinstance(result.get("rateLimits"), dict):
            raise CodexUsageError("app-server returned no rateLimits")
        return result
    finally:
        if process is not None:
            try:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=max(min(remaining(), 1), 0.01))
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=0.1)
            except (OSError, subprocess.SubprocessError):
                pass


def collect_codex() -> dict[str, Any] | None:
    """Codex subscription windows as the CLI returns them, or None on every local failure."""
    # API credentials describe request/minute billing, not a ChatGPT subscription window. Do not
    # let an API-key worker accidentally create a `codex` binding from an unrelated response.
    if any(os.environ.get(name, "").strip() for name in ("OPENAI_API_KEY", "CODEX_API_KEY")):
        return None
    try:
        return codex_app_server_request()
    except (CodexUsageError, OSError, ValueError) as error:
        print(f"usage: could not read codex usage: {error}", flush=True)
        return None


#: Explicit location of the Antigravity CLI (`agy`, the Gemini harness), for an install none of the
#: guesses below finds. Same reasoning as the Codex and Claude ones: a service's PATH is not the
#: installing shell's, and `~/.local/bin` — where `agy` installs itself — is not in it by default.
AGY_BIN_ENV = "AGENTIZ_AGY_BIN"
AGY_BIN_FALLBACKS = (
    "~/.local/bin/agy",
    "~/bin/agy",
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy",
)
#: One `agy usage` / `agy login --status` call. Both are a quick account lookup, not an agent turn.
AGY_USAGE_TIMEOUT_SEC = 20


def agy_cli_path() -> str | None:
    """Absolute path of the Antigravity CLI, or None when this worker user has none."""
    override = os.environ.get(AGY_BIN_ENV, "").strip()
    # An explicit setting is used as given: a wrong one has to fail loudly, not be guessed around.
    if override:
        return override
    found = shutil.which("agy")
    if found:
        return found
    for candidate in AGY_BIN_FALLBACKS:
        path = Path(candidate).expanduser()
        if os.access(path, os.X_OK):
            return str(path)
    return None


def _agy_timeout() -> float:
    """Configured per-call timeout, constrained so a bad environment cannot hang the reporter."""
    try:
        configured = float(os.environ.get("AGENTIZ_AGY_USAGE_TIMEOUT_SEC", AGY_USAGE_TIMEOUT_SEC))
    except ValueError:
        configured = AGY_USAGE_TIMEOUT_SEC
    return min(max(configured, 1), 60)


def collect_agy() -> dict[str, Any] | None:
    """The account's quota groups as `agy usage --json` reports them, or None on every local failure.

    The CLI owns its Google login and is the only process that sees the credential, so this asks
    it instead of reading its store — the same boundary Codex's `app-server` gives. What goes out
    is the command's own `data` block (`groups[].buckets[]`: `remaining_fraction`, `reset_time`,
    `window`), not interpreted here; `app-agentiz-agy-limits` decodes it.

    Quiet when the CLI is absent: every worker runs every collector, and a machine that simply
    does not use Antigravity is the normal case, not a fault to repeat into its journal every
    interval. A signed-out CLI answers a *sentence* with exit 0 instead of JSON, which is why the
    shape is checked rather than the exit status — and why a None here is then explained (or not)
    by `agy_credential_state`.
    """
    cli = agy_cli_path()
    if cli is None:
        return None
    try:
        result = subprocess.run(
            [cli, "usage", "--json"], cwd=str(Path.home()), stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=_agy_timeout(),
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"usage: could not read agy usage: {error.__class__.__name__}", flush=True)
        return None
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        print("usage: could not read agy usage: the CLI did not answer with JSON", flush=True)
        return None
    command = payload.get("command") if isinstance(payload, dict) else None
    data = command.get("data") if isinstance(command, dict) else None
    if not isinstance(payload, dict) or payload.get("status") != "SUCCESS" or not isinstance(data, dict):
        print("usage: could not read agy usage: unexpected answer", flush=True)
        return None
    groups = data.get("groups")
    if not isinstance(groups, list) or not groups:
        return None
    return data


def agy_credential_state() -> CredentialState:
    """Whether the Antigravity CLI on this machine is signed in.

    `agy login --status` is documented to exit 0 when signed in and 1 otherwise, and on a machine
    that never signed in it also says so (`Error: not signed in; run 'agy login' to sign in`).
    Both are required before this claims `expired`: an exit 1 with any other text, a timeout or a
    CLI that cannot start are ambiguities and stay `unknown` — a wrong "logged out" closes the
    claim gate for the whole machine. Only the **local** state is checked: a token the server
    revoked later is caught by the stage failure classifier instead.
    """
    cli = agy_cli_path()
    if cli is None:
        return CredentialState("missing", "no agy CLI on this machine")
    try:
        result = subprocess.run(
            [cli, "login", "--status"], cwd=str(Path.home()), stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=_agy_timeout(),
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return CredentialState("unknown", f"could not check: {error.__class__.__name__}")
    if result.returncode == 0:
        return CredentialState("ok")
    text = f"{result.stdout}\n{result.stderr}".lower()
    if result.returncode == 1 and "not signed in" in text:
        return CredentialState("expired", "agy is not signed in on this machine")
    return CredentialState("unknown", f"agy login --status exited {result.returncode}")


#: Harness key (as the server derives it in `lib/harness.ts`) → collector. A collector returning
#: None means "this harness is not usable on this machine", and nothing is sent: reporting an
#: empty result would auto-create a binding and a subscription for a harness nobody runs here.
COLLECTORS: dict[str, Callable[[], dict[str, Any] | None]] = {
    "claude": collect_claude,
    "codex": collect_codex,
    "agy": collect_agy,
}

#: Harness key → "can this machine authenticate at all", consulted **only** when that harness's
#: collector produced nothing. A harness with no probe keeps the pre-existing behaviour exactly:
#: no numbers means no report. Codex deliberately has none — its CLI owns its login and its
#: failure modes have not been proven the way Claude's have, and a wrong "logged out" here would
#: stop a working machine. `agy` has one because its CLI gives a documented, testable answer
#: (exit code plus wording) for exactly this question.
AUTH_PROBES: dict[str, Callable[[], CredentialState]] = {
    "claude": claude_credential_state,
    "agy": agy_credential_state,
}

#: How long one poke may take, and how often one may run. The server keeps asking while its
#: telemetry shows no open window, so the throttle only caps the cost of a poke that silently
#: fails to open one.
POKE_TIMEOUT_SEC = 180
POKE_MIN_INTERVAL_SEC = 600
#: The server stores the reason as a diagnosis, not as a log — see AgentCapacityService.
POKE_ERROR_MAX_LENGTH = 300

#: Explicit location of the Claude Code CLI, for an installation none of the guesses below finds.
CLAUDE_BIN_ENV = "AGENTIZ_CLAUDE_BIN"
#: Where that CLI actually lands when a person installs it the usual way. Looked at only after
#: PATH, and it exists because PATH is the wrong question for a daemon: systemd hands a service a
#: minimal PATH of its own, so `~/.local/bin` — the CLI's own default target — is invisible to the
#: worker even on a machine where `claude` works perfectly for its owner. That is exactly how the
#: poke failed with `[Errno 2] No such file or directory: 'claude'` every throttle interval while
#: nothing else on the worker noticed (the ACP stages reach their harness through `npx`).
CLAUDE_BIN_FALLBACKS = (
    "~/.local/bin/claude",
    "~/bin/claude",
    "~/.claude/local/claude",
    "/usr/local/bin/claude",
    "/opt/homebrew/bin/claude",
)


def claude_cli_path() -> str | None:
    """Absolute path of the Claude Code CLI, or None if this machine has none."""
    override = os.environ.get(CLAUDE_BIN_ENV, "").strip()
    # An explicit setting is used as given: a wrong one has to fail loudly, not be guessed around.
    if override:
        return override
    found = shutil.which("claude")
    if found:
        return found
    for candidate in CLAUDE_BIN_FALLBACKS:
        path = Path(candidate).expanduser()
        if os.access(path, os.X_OK):
            return str(path)
    return None


@dataclass(frozen=True)
class PokeOutcome:
    """What came of one poke. The reason travels back to the server on the next report, so it has
    to be one short human line rather than a traceback — see `UsageReporter._send_report`."""

    ok: bool
    error: str | None = None


def poke_claude() -> PokeOutcome:
    """Opens a session window with the cheapest possible request: one word to the smallest model,
    through the CLI that owns the credential. Sent when the server answers a usage report with
    `openWindow` — its reset-alignment logic wants the window's 5 hours to start now (see the
    server's `lib/harnessAlign.ts`). Best-effort like everything in this module: a failure is one
    warning line and the server simply asks again on a later report.
    """
    cli = claude_cli_path()
    if cli is None:
        message = ("no claude CLI found — looked at PATH, "
                   f"${CLAUDE_BIN_ENV} and {', '.join(CLAUDE_BIN_FALLBACKS)}")
        print(f"usage: window poke {message}", flush=True)
        return PokeOutcome(False, message)
    try:
        result = subprocess.run(
            [cli, "-p", "ok", "--model", "haiku"],
            cwd=str(Path.home()),
            capture_output=True,
            text=True,
            timeout=POKE_TIMEOUT_SEC,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f"usage: window poke could not run {cli}: {error}", flush=True)
        return PokeOutcome(False, f"could not run {cli}: {error}")
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().splitlines()
        last = detail[-1] if detail else ""
        print(f"usage: window poke exited {result.returncode}: {last}", flush=True)
        return PokeOutcome(False, f"{cli} exited {result.returncode}: {last}"[:POKE_ERROR_MAX_LENGTH])
    return PokeOutcome(True)


#: Harness key → the request that opens its session window. Only harnesses with a poker can be
#: reset-aligned when idle; the rest ignore `openWindow` and lose nothing else.
POKERS: dict[str, Callable[[], PokeOutcome]] = {
    "claude": poke_claude,
}


class UsageReporter:
    """Background loop that pushes every collector's payload to Agentiz.

    Runs beside the claim loop rather than inside it: the reports matter most exactly when this
    worker is claiming nothing because its subscription is spent.
    """

    def __init__(self, send: Callable[..., Any], interval_sec: int = USAGE_REPORT_INTERVAL_SEC) -> None:
        self._send = send
        self._interval = max(int(interval_sec), 10)
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._last_poke_at: dict[str, float] = {}
        self._pending_poke: dict[str, dict[str, Any]] = {}

    def _send_report(self, harness_key: str, raw: dict[str, Any] | None, auth: dict[str, Any] | None = None) -> Any:
        """One report, carrying what the last poke did.

        The outcome rides the next report instead of a channel of its own: the server asked for the
        poke through a report's response, so this is the same conversation, and a machine that
        cannot open a window is exactly a machine whose telemetry keeps arriving. A send that fails
        re-arms the outcome for the following tick — the server must not lose the only evidence
        that its request was carried out or refused.
        """
        poke = self._pending_poke.pop(harness_key, None)
        try:
            return self._send(harness_key, raw, poke, auth)
        except Exception:
            if poke is not None:
                self._pending_poke[harness_key] = poke
            raise

    def report_once(self) -> int:
        """Collects and sends every harness this machine can report on. Returns how many went out.

        Two shapes leave here. The usual one carries the collector's payload and, with it, the
        statement that the credential works — reading those numbers required it. The other
        carries **only** a credential verdict and no numbers at all: that is what a logged-out
        machine can still say, and it is the difference between the server showing "нужно войти
        заново" and a queue that silently stops moving.
        """
        sent = 0
        for harness_key, collect in COLLECTORS.items():
            raw: dict[str, Any] | None = None
            try:
                raw = collect()
            except (HTTPError, URLError, OSError, ValueError) as error:
                print(f"usage: could not read {harness_key} usage: {error}", flush=True)
            auth = self._auth_payload(harness_key, has_numbers=bool(raw))
            if not raw and auth is None:
                continue
            try:
                response = self._send_report(harness_key, raw, auth)
                sent += 1
            except Exception as error:  # noqa: BLE001 - telemetry must never break the worker
                print(f"usage: could not report {harness_key} usage: {error}", flush=True)
                continue
            if isinstance(response, dict) and response.get("openWindow"):
                self._maybe_poke(harness_key)
        return sent

    def _auth_payload(self, harness_key: str, has_numbers: bool) -> dict[str, Any] | None:
        """The credential statement to attach to this harness's report, if any.

        Numbers in hand ⇒ plainly `ok`: every collector here reads through the very credential a
        stage would use, so having read them *is* the proof. Nothing in hand ⇒ ask the probe, and
        report only a confident `expired`; `unknown` and `missing` stay silent on purpose (see
        `CredentialState`).
        """
        if has_numbers:
            return {"state": "ok"}
        probe = AUTH_PROBES.get(harness_key)
        if probe is None:
            return None
        try:
            state = probe()
        except Exception as error:  # noqa: BLE001 - a probe must never break the reporting loop
            print(f"usage: could not check {harness_key} credentials: {error}", flush=True)
            return None
        if state.state != "expired":
            return None
        print(f"usage: {harness_key} is not authorized on this machine: {state.detail}", flush=True)
        return {"state": "expired", **({"detail": state.detail} if state.detail else {})}

    def _maybe_poke(self, harness_key: str) -> None:
        """Answers the server's `openWindow` by opening a session window, then re-reports right
        away so the server sees the window it asked for and stops asking. Throttled locally: a
        poke that fails to move the telemetry must not turn into one request per report tick.
        """
        poker = POKERS.get(harness_key)
        if poker is None:
            return
        now = time.monotonic()
        last = self._last_poke_at.get(harness_key)
        if last is not None and now - last < POKE_MIN_INTERVAL_SEC:
            return
        self._last_poke_at[harness_key] = now
        outcome = poker()
        self._pending_poke[harness_key] = {
            "ok": outcome.ok,
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            **({"error": outcome.error} if outcome.error else {}),
        }
        if not outcome.ok:
            return
        print(f"usage: opened a {harness_key} session window on server request", flush=True)
        collect = COLLECTORS.get(harness_key)
        try:
            raw = collect() if collect else None
            if raw:
                self._send_report(harness_key, raw, {"state": "ok"})
        except Exception as error:  # noqa: BLE001 - telemetry must never break the worker
            print(f"usage: could not re-report {harness_key} usage after poke: {error}", flush=True)

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(target=self._loop, name="agentiz-usage", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2)

    def _loop(self) -> None:
        while not self._stop.is_set():
            self.report_once()
            self._stop.wait(self._interval)
