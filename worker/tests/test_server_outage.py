"""A server restart of up to ten minutes must not end a job on the worker."""
from urllib.error import URLError

from agentiz_worker import main


def make_client(monkeypatch, failures: int):
    calls: list[str] = []
    sleeps: list[float] = []

    def request(self, method, path, body=None, timeout=70):
        calls.append(path)
        if len(calls) <= failures:
            raise URLError("connection refused")
        return 200, {"ok": True}

    monkeypatch.setattr(main.Client, "request", request)
    monkeypatch.setattr(main.time, "sleep", sleeps.append)
    client = main.Client.__new__(main.Client)
    return client, calls, sleeps


JOB = {"jobId": "j1", "attempt": 1, "leaseToken": "t"}


def test_retry_schedule_outlasts_ten_minutes():
    assert sum(main.RESULT_RETRY_DELAYS_SEC) > 10 * 60


def test_a_milestone_waits_out_the_outage(monkeypatch):
    client, calls, sleeps = make_client(monkeypatch, failures=6)
    assert client.post("/jobs/j1/events:batch", JOB, {"events": []}, retry=True) == {"ok": True}
    assert len(calls) == 7 and sum(sleeps) > 0


def test_live_events_are_not_retried(monkeypatch):
    client, calls, _ = make_client(monkeypatch, failures=1)
    try:
        client.post("/jobs/j1/events:batch", JOB, {"events": []})
    except URLError:
        pass
    else:
        raise AssertionError("an unretried post must surface the outage")
    assert len(calls) == 1
