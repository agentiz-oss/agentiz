"""A task's own directory: cloned from the role's on first use, removed after its PR is merged.

The removal is the half that can destroy something, so most of this file is about what it refuses.
"""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from agentiz_worker.workspace_git import (
    WorkspaceGitError,
    prepare_task_workspace,
    preflight,
    remove_task_workspace,
)


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=repo, check=True, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT).stdout.strip()


def role_directory(tmp_path: Path) -> tuple[Path, Path, Path]:
    remote = tmp_path / "remote.git"
    subprocess.run(["git", "init", "--bare", "--initial-branch=main", str(remote)], check=True, stdout=subprocess.DEVNULL)
    role = tmp_path / "workspaces" / "smm-director"
    git(tmp_path, "clone", str(remote), str(role))
    git(role, "config", "user.name", "Role")
    git(role, "config", "user.email", "role@example.test")
    (role / "README.md").write_text("base\n")
    git(role, "add", "README.md")
    git(role, "commit", "-m", "base")
    git(role, "push", "-u", "origin", "main")
    return role, remote, tmp_path / "workspaces"


def test_clone_looks_like_a_checkout_of_the_remote_not_of_the_role_directory(tmp_path: Path) -> None:
    role, remote, root = role_directory(tmp_path)
    # A local commit of the role directory's own must not leak into the task's directory.
    (role / "local.txt").write_text("role only\n")
    git(role, "add", "local.txt")
    git(role, "commit", "-m", "unpushed role commit")
    task = root / "smm-director--abcd1234"

    assert prepare_task_workspace(task, role) is True

    assert git(task, "remote", "get-url", "origin") == str(remote)
    assert git(task, "rev-parse", "HEAD") == git(remote, "rev-parse", "refs/heads/main")
    assert not (task / "local.txt").exists()
    assert git(task, "config", "user.email") == "role@example.test"
    # And the very first run's preflight accepts it.
    preflight(task, {"id": "p1", "revision": 1, "remote": "origin"}, None)
    # A second run reuses it rather than cloning again.
    assert prepare_task_workspace(task, role) is False


def _merged_task_directory(tmp_path: Path) -> tuple[Path, Path, dict]:
    role, _, root = role_directory(tmp_path)
    task = root / "smm-director--abcd1234"
    prepare_task_workspace(task, role)
    git(task, "checkout", "-b", "agentiz/fix")
    (task / "fix.txt").write_text("fix\n")
    git(task, "add", "fix.txt")
    git(task, "commit", "-m", "fix")
    git(task, "push", "-u", "origin", "agentiz/fix")
    pushed = git(task, "rev-parse", "HEAD")
    git(task, "checkout", "main")
    return role, task, {"basePath": str(role), "pushedCommitSha": pushed, "workspaceRoots": [str(root)]}


def test_removes_a_task_directory_whose_work_is_all_pushed(tmp_path: Path) -> None:
    role, task, info = _merged_task_directory(tmp_path)
    remove_task_workspace(task, info)
    assert not task.exists()
    assert role.exists()
    # Idempotent: asked again, nothing to do and no error.
    assert "уже нет" in remove_task_workspace(task, info)["summary"]


def test_keeps_uncommitted_work(tmp_path: Path) -> None:
    _, task, info = _merged_task_directory(tmp_path)
    (task / "late.txt").write_text("late\n")
    with pytest.raises(WorkspaceGitError, match="uncommitted"):
        remove_task_workspace(task, info)
    assert task.exists()


def test_keeps_a_commit_nobody_pushed(tmp_path: Path) -> None:
    _, task, info = _merged_task_directory(tmp_path)
    (task / "more.txt").write_text("more\n")
    git(task, "add", "more.txt")
    git(task, "commit", "-m", "after the merge")
    with pytest.raises(WorkspaceGitError, match="on no remote branch"):
        remove_task_workspace(task, info)
    assert task.exists()


def test_never_removes_the_role_directory(tmp_path: Path) -> None:
    role, _, info = _merged_task_directory(tmp_path)
    with pytest.raises(WorkspaceGitError, match="role directory"):
        remove_task_workspace(role, info)
    assert role.exists()


def test_never_removes_a_checkout_without_the_task_marker(tmp_path: Path) -> None:
    role, _, root = role_directory(tmp_path)
    other = root / "hand-made"
    git(tmp_path, "clone", str(role), str(other))
    with pytest.raises(WorkspaceGitError, match="not a task directory"):
        remove_task_workspace(other, {"basePath": str(role), "workspaceRoots": [str(root)]})
    assert other.exists()


def test_never_removes_outside_the_roots(tmp_path: Path) -> None:
    _, task, info = _merged_task_directory(tmp_path)
    with pytest.raises(WorkspaceGitError, match="outside the worker's workspace roots"):
        remove_task_workspace(task, {**info, "workspaceRoots": [str(tmp_path / "elsewhere")]})
    assert task.exists()
