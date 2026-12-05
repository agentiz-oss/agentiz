import os

from agentiz_worker.agent_api import agent_api_env, agent_api_environment, agent_api_url


def test_url_sits_next_to_the_worker_api():
    assert agent_api_url("https://agentiz.example.com/api/agentiz/worker/v1") == "https://agentiz.example.com/api/agentiz/agent/v1"
    assert agent_api_url("http://localhost:17280/") == "http://localhost:17280/api/agentiz/agent/v1"


def test_no_token_no_variables():
    assert agent_api_env("https://x/api/agentiz/worker/v1", None) == {}
    assert agent_api_env("https://x/api/agentiz/worker/v1", {"repository": None}) == {}
    assert agent_api_env("https://x/api/agentiz/worker/v1", {"agentApi": None}) == {}


def test_token_becomes_environment_and_is_restored(monkeypatch):
    monkeypatch.setenv("AGENTIZ_API_URL", "previous")
    monkeypatch.delenv("AGENTIZ_RUN_TOKEN", raising=False)
    env = agent_api_env("https://x/api/agentiz/worker/v1", {"agentApi": {"token": "agr1.run.1.sig"}})
    with agent_api_environment(env):
        assert os.environ["AGENTIZ_RUN_TOKEN"] == "agr1.run.1.sig"
        assert os.environ["AGENTIZ_API_URL"] == "https://x/api/agentiz/agent/v1"
    assert os.environ["AGENTIZ_API_URL"] == "previous"
    assert "AGENTIZ_RUN_TOKEN" not in os.environ
