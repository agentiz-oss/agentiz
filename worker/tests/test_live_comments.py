"""Soft amendments: remarks from the thread reach the live agent in the same conversation."""

from __future__ import annotations

import sys
import types
from pathlib import Path

from agentiz_worker import main as worker_main
from agentiz_worker.interactions import HumanInteractionBroker
from agentiz_worker.live_comments import AMENDMENT_HEADER, CARRIED_HEADER, MAX_AMENDMENT_ROUNDS, LiveComments


class FakeClient:
    def __init__(self, batches, accept=None, fail_fetch=False):
        self.batches = list(batches)
        self.accept = accept
        self.fail_fetch = fail_fetch
        self.calls = []

    def post(self, path, job, extra, timeout=70):
        self.calls.append((path, extra))
        if path.endswith("/comments"):
            if self.fail_fetch:
                raise OSError("down")
            return {"comments": self.batches.pop(0) if self.batches else []}
        if path.endswith("/comments/ack"):
            ids = extra["ids"] if self.accept is None else [i for i in extra["ids"] if i in self.accept]
            return {"delivered": ids}
        raise AssertionError(path)


JOB = {"jobId": "j1", "attempt": 1, "leaseToken": "t", "liveComments": True}


def remark(cid, body, kind="human", name="board"):
    return {"id": cid, "authorKind": kind, "authorName": name, "body": body, "createdAt": "2026-12-08T10:42:00.000Z"}


def test_disabled_job_never_calls_the_server():
    client = FakeClient([[remark("c1", "x")]])
    live = LiveComments(client, {**JOB, "liveComments": False})
    assert live.stage_preamble("s1", "dev") == ""
    assert live.poller("s1", "dev") is None
    assert client.calls == []


def test_poll_acknowledges_and_formats_amendment():
    client = FakeClient([[remark("c1", "Без бокалов вина на фото")]])
    live = LiveComments(client, JOB)
    message = live.poller("s1", "designer")()
    assert message.startswith(AMENDMENT_HEADER)
    assert "Без бокалов вина на фото" in message
    assert "Не начинай заново" in message
    ack = [extra for path, extra in client.calls if path.endswith("/ack")][0]
    assert ack == {"ids": ["c1"], "stageExecutionId": "s1", "role": "designer"}
    assert [c["id"] for c in live.delivered] == ["c1"]


def test_only_acknowledged_remarks_reach_the_agent():
    client = FakeClient([[remark("c1", "взята"), remark("c2", "чужая")]], accept={"c1"})
    live = LiveComments(client, JOB)
    message = live.poller("s1", "dev")()
    assert "взята" in message and "чужая" not in message


def test_fetch_failure_is_no_remarks_not_a_failure():
    live = LiveComments(FakeClient([], fail_fetch=True), JOB)
    assert live.poller("s1", "dev")() is None


def test_later_stage_is_told_what_earlier_stage_received():
    client = FakeClient([[remark("c1", "без бокалов")], [], [remark("c2", "и формат 4:5")]])
    live = LiveComments(client, JOB)
    assert live.stage_preamble("s1", "dev") .startswith(AMENDMENT_HEADER)
    live.poller("s1", "dev")()  # nothing new
    preamble = live.stage_preamble("s2", "reviewer")
    assert preamble.startswith(CARRIED_HEADER)
    assert "без бокалов" in preamble and "и формат 4:5" in preamble


def _fake_openhands(monkeypatch, sent):
    class FakeConversation:
        def __init__(self, agent, workspace, callbacks):
            self.state = types.SimpleNamespace(execution_status="finished")

        def send_message(self, message):
            sent.append(message)

        def run(self):
            pass

        def close(self):
            pass

    class FakeAgent:
        def __init__(self, **kwargs):
            pass

        def close(self):
            pass

    agent_mod = types.ModuleType("openhands.sdk.agent")
    agent_mod.ACPAgent = FakeAgent
    conv_mod = types.ModuleType("openhands.sdk.conversation")
    conv_mod.Conversation = FakeConversation
    for name, module in {
        "openhands": types.ModuleType("openhands"),
        "openhands.sdk": types.ModuleType("openhands.sdk"),
        "openhands.sdk.agent": agent_mod,
        "openhands.sdk.conversation": conv_mod,
    }.items():
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(worker_main, "install_acp_human_input", lambda *a, **k: __import__("contextlib").nullcontext())


def test_run_openhands_feeds_amendments_into_the_same_conversation(monkeypatch, tmp_path: Path):
    sent: list[str] = []
    _fake_openhands(monkeypatch, sent)
    queue = ["правка 1", "правка 2"]
    status, _ = worker_main.run_openhands(
        "host", ["claude-agent-acp"], None, "задача", object(), tmp_path, lambda _t: None,
        HumanInteractionBroker.__new__(HumanInteractionBroker),
        poll_amendment=lambda: queue.pop(0) if queue else None,
    )
    assert status == "finished"
    assert sent == ["задача", "правка 1", "правка 2"]


def test_amendment_rounds_are_capped(monkeypatch, tmp_path: Path):
    sent: list[str] = []
    _fake_openhands(monkeypatch, sent)
    worker_main.run_openhands(
        "host", ["claude-agent-acp"], None, "задача", object(), tmp_path, lambda _t: None,
        HumanInteractionBroker.__new__(HumanInteractionBroker),
        poll_amendment=lambda: "ещё правка",
    )
    assert len(sent) == 1 + MAX_AMENDMENT_ROUNDS
