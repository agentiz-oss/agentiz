import pytest

from agentiz_worker import main
from agentiz_worker.main import HttpStatusError, Settings, post_failure_result

JOB = {"jobId": "j1", "attempt": 1, "leaseToken": "t"}


class FakeClient:
    def __init__(self, refuse_diff_with=None):
        self.sent = []
        self.refuse_diff_with = refuse_diff_with

    def post(self, path, job, body, timeout=70, retry=None):
        self.sent.append(body)
        if self.refuse_diff_with and "patchBase64" in body:
            raise HttpStatusError(f"POST {path}: HTTP {self.refuse_diff_with}: too large", self.refuse_diff_with)
        return {}


def failure(**extra):
    return {"resultId": "r1", "status": "failed", "errorMessage": "POST /result: HTTP 413", "stageOutputs": [],
            "fileOps": [{"op": "upsert"}], "patch": "x", "patchBase64": "eA==", "treeSha": "abc", **extra}


def test_refused_failure_report_is_resent_without_the_diff():
    client = FakeClient(refuse_diff_with=413)
    post_failure_result(client, JOB, failure(git={"baseBranch": "main"}))
    assert len(client.sent) == 2
    slim = client.sent[1]
    assert "patchBase64" not in slim and "fileOps" not in slim and "treeSha" not in slim
    assert slim["status"] == "failed" and slim["git"] == {"baseBranch": "main"}
    assert slim["resultId"] != "r1"
    assert "HTTP 413" in slim["errorMessage"] and "остались в папке" in slim["errorMessage"]


def test_accepted_failure_report_is_sent_once():
    client = FakeClient()
    post_failure_result(client, JOB, failure())
    assert len(client.sent) == 1


def test_lost_lease_is_not_retried():
    client = FakeClient(refuse_diff_with=409)
    with pytest.raises(HttpStatusError):
        post_failure_result(client, JOB, failure())
    assert len(client.sent) == 1


def test_job_loop_survives_a_job_that_raises(tmp_path, monkeypatch):
    settings = Settings.from_mapping({"apiUrl": "https://x/api/agentiz/worker/v1", "token": "t",
                                      "workspace": str(tmp_path)}, once=False)
    jobs = iter([{"jobId": "a"}, {"jobId": "b"}])
    ran = []

    class Stop(BaseException):
        pass

    class Client:
        def claim(self):
            try:
                return next(jobs)
            except StopIteration:
                raise Stop()

    def execute(client, job, settings):
        ran.append(job["jobId"])
        raise HttpStatusError("POST /result: HTTP 413", 413)

    monkeypatch.setattr(main, "execute_job", execute)
    monkeypatch.setattr(main.time, "sleep", lambda _s: None)
    with pytest.raises(Stop):
        main.job_loop(settings, Client())
    assert ran == ["a", "b"]


def _client(tmp_path):
    from agentiz_worker.main import Client
    return Client(Settings.from_mapping({"apiUrl": "https://x/api/agentiz/worker/v1", "token": "t",
                                         "workspace": str(tmp_path)}, once=False))


def test_result_is_resent_after_a_dropped_connection(tmp_path, monkeypatch):
    from urllib.error import URLError
    client = _client(tmp_path)
    calls = []

    def request(method, path, body=None, timeout=70):
        calls.append(body["resultId"])
        if len(calls) < 3:
            raise URLError("[SSL: UNEXPECTED_EOF_WHILE_READING]")
        return 200, {"ok": True}

    monkeypatch.setattr(client, "request", request)
    monkeypatch.setattr(main.time, "sleep", lambda _s: None)
    assert client.post("/jobs/j1/result", JOB, {"resultId": "r1"}) == {"ok": True}
    assert calls == ["r1", "r1", "r1"]


def test_result_retries_a_gateway_error_but_not_a_refusal(tmp_path, monkeypatch):
    client = _client(tmp_path)
    codes = iter([503, 413])
    monkeypatch.setattr(main.time, "sleep", lambda _s: None)

    def request(method, path, body=None, timeout=70):
        code = next(codes)
        raise HttpStatusError(f"HTTP {code}", code)

    monkeypatch.setattr(client, "request", request)
    with pytest.raises(HttpStatusError) as caught:
        client.post("/jobs/j1/result", JOB, {"resultId": "r1"})
    assert caught.value.code == 413


def test_heartbeat_is_not_retried(tmp_path, monkeypatch):
    from urllib.error import URLError
    client = _client(tmp_path)
    calls = []

    def request(method, path, body=None, timeout=70):
        calls.append(path)
        raise URLError("down")

    monkeypatch.setattr(client, "request", request)
    with pytest.raises(URLError):
        client.post("/jobs/j1/heartbeat", JOB, {})
    assert len(calls) == 1
