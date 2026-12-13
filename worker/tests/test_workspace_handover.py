"""What the worker tells the server when a delivery fails, and that it takes no lock on the way.

The server frees a pinned workspace the moment a result arrives and may hand the follow-up job (the
push that very result queued) to another slot within milliseconds. A worker-side lock outliving the
result is how the director's planning run ended in `push_failed` with the directory reserved for six
hours (2026-12-08); the server's `AgentRunJob.workspaceKey` is now the only arbiter.
"""
from __future__ import annotations

import subprocess
from pathlib import Path

from agentiz_worker import main
from agentiz_worker.main import Settings, execute_job


def _repo(tmp_path: Path) -> Path:
    repo = tmp_path / "director"
    subprocess.run(["git", "init", "-q", "--initial-branch=main", str(repo)], check=True)
    return repo


class RecordingClient:
    def __init__(self):
        self.result: dict | None = None

    def post(self, path, job, body, timeout=70, retry=None):
        if path.endswith("/result"):
            self.result = body
        return {}

    def heartbeat(self, job):
        return {}

    def secrets(self, job):
        return {}


def _settings(tmp_path: Path) -> Settings:
    return Settings.from_mapping({"apiUrl": "https://x/api/agentiz/worker/v1", "token": "t",
                                  "workspace": str(tmp_path / "managed")}, once=True)


def test_a_pinned_run_leaves_no_lock_behind(tmp_path: Path) -> None:
    repo = _repo(tmp_path)
    client = RecordingClient()
    execute_job(client, {"jobId": "job-1", "attempt": 1, "leaseToken": "t", "jobKind": "pipeline",
                         "workspace": {"path": str(repo)}, "stages": [], "task": {}}, _settings(tmp_path))
    assert client.result and client.result["status"] == "succeeded"
    assert not (repo / ".git" / "agentiz-workspace.lock").exists()


def _action_job(repo: Path) -> dict:
    return {"jobId": "job-2", "attempt": 1, "leaseToken": "t", "jobKind": "workspace_commit_push",
            "workspace": {"path": str(repo)}, "proposal": {"id": "p1", "revision": 1}, "task": {}}


def test_a_network_failure_of_a_push_is_reported_as_transient(tmp_path: Path, monkeypatch) -> None:
    repo = _repo(tmp_path)
    client = RecordingClient()

    def offline(*_args, **_kwargs):
        raise RuntimeError("git push failed: fatal: unable to access 'https://github.com/x/': Could not resolve host")

    monkeypatch.setattr(main, "run_action", offline)
    execute_job(client, _action_job(repo), _settings(tmp_path))
    assert client.result["status"] == "failed"
    assert client.result["errorClass"] == "transient"


def test_a_conflict_is_not_transient(tmp_path: Path, monkeypatch) -> None:
    repo = _repo(tmp_path)
    client = RecordingClient()

    def conflict(*_args, **_kwargs):
        raise RuntimeError("Remote base branch moved and the reviewed change conflicts with it; rebase aborted")

    monkeypatch.setattr(main, "run_action", conflict)
    execute_job(client, _action_job(repo), _settings(tmp_path))
    assert client.result["status"] == "failed"
    assert "errorClass" not in client.result


def test_a_failed_pipeline_is_never_marked_transient(tmp_path: Path, monkeypatch) -> None:
    """Repeating a pipeline would re-run the agent; only delivery jobs are retried on their own."""
    repo = _repo(tmp_path)
    client = RecordingClient()

    def offline_stage(*_args, **_kwargs):
        raise RuntimeError("Could not resolve host: api.anthropic.com")

    monkeypatch.setattr(main, "run_bash_fixture", offline_stage)
    stage = {"executionId": "s1", "agent": {"kind": "bash-fixture", "config": {"bashCommand": ["true"]}},
             "runtime": {"mode": "host"}}
    execute_job(client, {"jobId": "job-3", "attempt": 1, "leaseToken": "t", "jobKind": "pipeline",
                         "workspace": {"path": str(repo)}, "stages": [stage], "task": {}}, _settings(tmp_path))
    assert client.result["status"] == "failed"
    assert "errorClass" not in client.result
