import pytest

from agentiz_worker.main import MAX_SLOTS, Client, Settings, WorkerError, slot_count


def test_slot_count_defaults_and_bounds():
    assert slot_count(None) == 1
    assert slot_count("") == 1
    assert slot_count("3") == 3
    with pytest.raises(WorkerError):
        slot_count(0)
    with pytest.raises(WorkerError):
        slot_count(MAX_SLOTS + 1)
    with pytest.raises(WorkerError):
        slot_count("many")


def test_profile_slots_and_env_override(tmp_path, monkeypatch):
    profile = {"apiUrl": "https://x/api/agentiz/worker/v1", "token": "t", "workspace": str(tmp_path), "slots": 2}
    monkeypatch.delenv("AGENTIZ_WORKER_SLOTS", raising=False)
    assert Settings.from_mapping(profile, once=False).slots == 2
    monkeypatch.setenv("AGENTIZ_WORKER_SLOTS", "4")
    assert Settings.from_mapping(profile, once=False).slots == 4


def test_registration_reports_the_slot_count(tmp_path, monkeypatch):
    profile = {"apiUrl": "https://x/api/agentiz/worker/v1", "token": "t", "workspace": str(tmp_path), "slots": 3}
    monkeypatch.delenv("AGENTIZ_WORKER_SLOTS", raising=False)
    client = Client(Settings.from_mapping(profile, once=False))
    sent = {}
    monkeypatch.setattr(client, "request", lambda method, path, body=None: (sent.update(body or {}), (200, {}))[1])
    client.register()
    assert sent["capabilities"]["maxConcurrency"] == 3
