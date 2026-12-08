"""The delivery lane: git jobs are claimed beside the agent slots, never behind them."""
import pytest

from agentiz_worker import main
from agentiz_worker.main import Client, Settings


def _settings(tmp_path):
    return Settings.from_mapping({"apiUrl": "https://x/api/agentiz/worker/v1", "token": "t",
                                  "workspace": str(tmp_path)}, once=False)


def test_claim_names_the_lane_only_when_asked(tmp_path, monkeypatch):
    client = Client(_settings(tmp_path))
    bodies = []
    monkeypatch.setattr(client, "request", lambda method, path, body, **_: (bodies.append(body), (204, None))[1])
    client.claim()
    client.claim("delivery")
    assert "lane" not in bodies[0]
    assert bodies[1]["lane"] == "delivery"


def test_job_loop_claims_through_its_lane(tmp_path, monkeypatch):
    lanes = []

    class Stop(BaseException):
        pass

    class FakeClient:
        def claim(self, lane=None):
            lanes.append(lane)
            raise Stop()

    monkeypatch.setattr(main.time, "sleep", lambda _s: None)
    with pytest.raises(Stop):
        main.job_loop(_settings(tmp_path), FakeClient(), lane="delivery")
    assert lanes == ["delivery"]
