"""Agent API credentials for the agent process.

A pipeline with ``spec.agentApi: true`` gets a run token with the job secrets (see the server's
``AgentWorkerApiService.issueSecrets``). The agent CLI is a subprocess that inherits this process's
environment, so the token reaches it the same way ``MAX_THINKING_TOKENS`` does: set around the
stage, restored afterwards. One job runs at a time per worker process, which is what makes a
process-wide variable safe here.
"""

from __future__ import annotations

import contextlib
import os
from typing import Any, Iterator

WORKER_API_SUFFIX = "/api/agentiz/worker/v1"
AGENT_API_SUFFIX = "/api/agentiz/agent/v1"
ENV_URL = "AGENTIZ_API_URL"
ENV_TOKEN = "AGENTIZ_RUN_TOKEN"


def agent_api_url(worker_api_url: str) -> str:
    """The Agent API lives next to the Worker API on the same server."""
    base = worker_api_url.rstrip("/")
    if base.endswith(WORKER_API_SUFFIX):
        base = base[: -len(WORKER_API_SUFFIX)]
    return f"{base}{AGENT_API_SUFFIX}"


def agent_api_env(worker_api_url: str, secrets: dict[str, Any] | None) -> dict[str, str]:
    """Variables to export for the agent, or nothing when the server issued no token."""
    agent_api = (secrets or {}).get("agentApi")
    token = agent_api.get("token") if isinstance(agent_api, dict) else None
    if not token:
        return {}
    return {ENV_URL: agent_api_url(worker_api_url), ENV_TOKEN: str(token)}


@contextlib.contextmanager
def agent_api_environment(env: dict[str, str]) -> Iterator[None]:
    """Export ``env`` for the duration of the block, then put back whatever was there before."""
    previous = {key: os.environ.get(key) for key in env}
    os.environ.update(env)
    try:
        yield
    finally:
        for key, value in previous.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
