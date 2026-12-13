"""How a run's thinking level reaches each harness — see reasoning_settings in main.py."""
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from unittest import mock

from agentiz_worker import main
from agentiz_worker.main import WorkerError, harness_for_command, reasoning_settings, stage_config


def stage(**agent):
    return {"runtime": {"mode": "host"}, "agent": {"kind": "openhands-acp",
            "config": {"acpCommand": ["npx", "@agentclientprotocol/claude-agent-acp"]}, **agent}}


def stage_for(command, **agent):
    return {"runtime": {"mode": "host"}, "agent": {"kind": "openhands-acp", "config": {"acpCommand": command}, **agent}}


class StageConfigTest(unittest.TestCase):
    def test_absent_level_is_none(self):
        self.assertIsNone(stage_config(stage())[5])

    def test_level_is_read(self):
        self.assertEqual(stage_config(stage(reasoningLevel="high"))[5], "high")

    def test_unknown_level_is_refused(self):
        with self.assertRaises(WorkerError):
            stage_config(stage(reasoningLevel="ultra"))


class ReasoningSettingsTest(unittest.TestCase):
    def setUp(self):
        self.notes: list[str] = []

    def test_no_level_changes_nothing(self):
        with reasoning_settings("claude", "sonnet", None, self.notes.append) as model:
            self.assertEqual(model, "sonnet")
            self.assertNotIn("MAX_THINKING_TOKENS", os.environ)
        self.assertEqual(self.notes, [])

    def test_claude_sets_and_restores_the_budget(self):
        with reasoning_settings("claude", "sonnet", "high", self.notes.append) as model:
            self.assertEqual(model, "sonnet")
            self.assertEqual(os.environ["MAX_THINKING_TOKENS"], "31999")
        self.assertNotIn("MAX_THINKING_TOKENS", os.environ)
        self.assertEqual(len(self.notes), 1)

    def test_claude_restores_a_pre_existing_budget(self):
        os.environ["MAX_THINKING_TOKENS"] = "123"
        try:
            with reasoning_settings("claude", None, "low", self.notes.append):
                self.assertEqual(os.environ["MAX_THINKING_TOKENS"], "4000")
            self.assertEqual(os.environ["MAX_THINKING_TOKENS"], "123")
        finally:
            os.environ.pop("MAX_THINKING_TOKENS", None)

    def test_codex_carries_the_level_in_the_model_id(self):
        with reasoning_settings("codex", "gpt-5.5", "xhigh", self.notes.append) as model:
            self.assertEqual(model, "gpt-5.5/xhigh")

    def test_codex_without_a_model_warns_instead_of_guessing(self):
        with reasoning_settings("codex", None, "high", self.notes.append) as model:
            self.assertIsNone(model)
        self.assertIn("пропущен", self.notes[0])

    def test_unknown_harness_warns(self):
        with reasoning_settings("acp", "m", "high", self.notes.append) as model:
            self.assertEqual(model, "m")
        self.assertIn("пропущен", self.notes[0])

    def test_agy_replaces_the_level_inside_the_model_id(self):
        # `agy acp` splits a full id into family + thought_level, so the level IS the suffix.
        for model, level, expected in [
            ("gemini-4-hydrogen-high", "low", "gemini-4-hydrogen-low"),
            ("gemini-4-hydrogen-low", "xhigh", "gemini-4-hydrogen-xhigh"),
            ("gemini-4-hydrogen-medium", "medium", "gemini-4-hydrogen-medium"),
            ("gemini-4-hydrogen", "high", "gemini-4-hydrogen-high"),
        ]:
            with self.subTest(model=model, level=level):
                self.notes.clear()
                with reasoning_settings("agy", model, level, self.notes.append) as effective:
                    self.assertEqual(effective, expected)
                self.assertIn(expected, self.notes[0])

    def test_agy_without_a_model_warns_instead_of_guessing_a_family(self):
        with reasoning_settings("agy", None, "high", self.notes.append) as model:
            self.assertIsNone(model)
        self.assertIn("пропущен", self.notes[0])

    def test_agy_without_a_level_keeps_the_model_untouched(self):
        with reasoning_settings("agy", "gemini-4-hydrogen-high", None, self.notes.append) as model:
            self.assertEqual(model, "gemini-4-hydrogen-high")
        self.assertEqual(self.notes, [])

    def test_agy_does_not_touch_the_environment(self):
        with reasoning_settings("agy", "gemini-4-hydrogen-high", "low", self.notes.append):
            self.assertNotIn("MAX_THINKING_TOKENS", os.environ)


class HarnessForCommandTest(unittest.TestCase):
    """The label a stage's questions carry and the key the level is applied by."""

    def test_known_harnesses(self):
        self.assertEqual(harness_for_command(["npx", "-y", "@agentclientprotocol/claude-agent-acp@0.115.0"]), "claude")
        self.assertEqual(harness_for_command(["npx", "-y", "@agentclientprotocol/codex-acp@1.1.14"]), "codex")
        self.assertEqual(harness_for_command([sys.executable, "-m", "agentiz_worker.codex_acp"]), "codex")
        self.assertEqual(harness_for_command(["agy", "acp"]), "agy")
        self.assertEqual(harness_for_command(["/home/dev1/.local/bin/agy", "acp"]), "agy")

    def test_anything_else_stays_acp(self):
        self.assertEqual(harness_for_command(["some-other-acp", "--stdio"]), "acp")
        # A path that merely contains the letters is not the CLI.
        self.assertEqual(harness_for_command(["/opt/agyptian/server", "acp"]), "acp")


class AgyCommandTest(unittest.TestCase):
    def test_a_bare_agy_the_service_path_cannot_see_is_replaced(self):
        with mock.patch.object(main.shutil, "which", return_value=None), \
                mock.patch.object(main, "agy_cli_path", return_value="/home/dev1/.local/bin/agy"):
            self.assertEqual(main.resolve_agy_executable(["agy", "acp"]), ["/home/dev1/.local/bin/agy", "acp"])

    def test_a_bare_agy_on_the_path_is_left_alone(self):
        with mock.patch.object(main.shutil, "which", return_value="/usr/bin/agy"):
            self.assertEqual(main.resolve_agy_executable(["agy", "acp"]), ["agy", "acp"])

    def test_no_install_anywhere_leaves_the_command_for_the_worker_to_report(self):
        with mock.patch.object(main.shutil, "which", return_value=None), \
                mock.patch.object(main, "agy_cli_path", return_value=None):
            self.assertEqual(main.resolve_agy_executable(["agy", "acp"]), ["agy", "acp"])

    def test_other_commands_are_never_rewritten(self):
        with mock.patch.object(main.shutil, "which", return_value=None), \
                mock.patch.object(main, "agy_cli_path", return_value="/x/agy"):
            self.assertEqual(main.resolve_agy_executable(["/opt/agy", "acp"]), ["/opt/agy", "acp"])
            self.assertEqual(main.resolve_agy_executable(["npx", "-y", "agy"]), ["npx", "-y", "agy"])

    def test_stage_config_launches_what_the_role_says(self):
        with mock.patch.object(main.shutil, "which", return_value="/usr/bin/agy"):
            config = stage_config(stage_for(["agy", "acp"], model="gemini-4-hydrogen-high", reasoningLevel="low"))
        self.assertEqual(config[2], ["agy", "acp"])
        self.assertEqual(config[3], "gemini-4-hydrogen-high")
        self.assertEqual(config[5], "low")
