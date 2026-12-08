"""Safe Git delivery for a prepared worker workspace.

The server stores and approves a tree hash; this module only commits, pushes or resets when the
same checkout still has that exact tree. Credentials remain whatever the machine's Git already
uses. No command uses a shell, force push, or ``git clean -x``.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any
from urllib.parse import urlsplit, urlunsplit


class WorkspaceGitError(RuntimeError):
    pass


_TRANSIENT_GIT_PATTERNS = (
    "could not resolve host", "connection timed out", "connection reset", "connection refused",
    "operation timed out", "timed out after", "the remote end hung up", "early eof", "rpc failed",
    "unable to access", "could not read from remote repository", "temporary failure in name resolution",
    "the requested url returned error: 5", "http 5", "gnutls", "ssl_read", "tls connection",
    "network is unreachable", "no route to host", "already in use by another worker process",
)


def is_transient_error(error: BaseException | str) -> bool:
    """Whether a failed delivery is worth repeating later rather than asking a person.

    Only causes that pass by themselves: the network, the Git host's 5xx, a directory still being
    handed over. Everything about *content* — a rebase conflict, a tree that changed after review, a
    marker of another proposal — stays permanent, because repeating it would only repeat the refusal.
    The server reads the answer as `errorClass: "transient"` and decides how many times to retry.
    """
    text = str(error).lower()
    if "conflicts with it" in text or "tree changed" in text or "marker" in text:
        return False
    return any(pattern in text for pattern in _TRANSIENT_GIT_PATTERNS)


def _git(repo: Path, args: list[str], check: bool = True) -> str:
    result = subprocess.run(["git", *args], cwd=str(repo), text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, check=False, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if check and result.returncode:
        raise WorkspaceGitError(f"git {' '.join(args)} failed: {redact_git_output(result.stdout).strip()}")
    return result.stdout.strip()


def _git_try(repo: Path, args: list[str]) -> tuple[int, str]:
    """Like `_git`, but hands back the exit code instead of raising — for commands whose failure is an answer."""
    result = subprocess.run(["git", *args], cwd=str(repo), text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, check=False, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    return result.returncode, redact_git_output(result.stdout).strip()


def redact_git_output(value: str) -> str:
    return re.sub(r"(https?://)[^/@\s]+@", r"\1", value)


def safe_remote_url(value: str) -> str:
    value = value.strip()
    if value.startswith(("http://", "https://")):
        parts = urlsplit(value)
        host = parts.hostname or ""
        if parts.port:
            host = f"{host}:{parts.port}"
        return urlunsplit((parts.scheme, host, parts.path, parts.query, parts.fragment))
    return redact_git_output(value)


def _remote_identity(value: str) -> str:
    clean = safe_remote_url(value).removesuffix(".git").rstrip("/")
    if re.match(r"^[^/@:]+@[^:]+:", clean):
        user_host, path = clean.split(":", 1)
        return f"{user_host.split('@', 1)[1].lower()}/{path.lstrip('/')}"
    if "://" in clean:
        parts = urlsplit(clean)
        return f"{(parts.hostname or '').lower()}/{parts.path.lstrip('/')}"
    return clean.lower()


def _marker_path(root: Path) -> Path:
    return Path(_git(root, ["rev-parse", "--git-path", "agentiz-workspace-proposal.json"]))


def _load_marker(root: Path) -> dict[str, Any] | None:
    path = _marker_path(root)
    if not path.is_absolute():
        path = root / path
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise WorkspaceGitError(f"Invalid Agentiz workspace marker {path}: {error}") from error


def _save_marker(root: Path, marker: dict[str, Any]) -> None:
    path = _marker_path(root)
    if not path.is_absolute():
        path = root / path
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(marker, indent=2) + "\n")
    temporary.replace(path)


def _remove_marker(root: Path) -> None:
    path = _marker_path(root)
    if not path.is_absolute():
        path = root / path
    path.unlink(missing_ok=True)


def _workspace_root(path: Path) -> Path:
    """The checkout's top level. Deliberately *not* a lock.

    Who is in a directory is decided by the server alone: the claim keeps a second job of the same
    directory queued while the first is `leased`/`running` (`AgentRunJob.workspaceKey`), and a job
    reports its result only after it has stopped touching the directory. The `flock` this used to
    take could outlive the server's "done" by the second the process needed to leave, and the push
    that very result queued failed in that second as `push_failed`, holding the directory until a
    person released it (smm-director, 2026-12-07/08).
    """
    return Path(_git(path, ["rev-parse", "--show-toplevel"])).resolve()


def _recover_stale_marker(root: Path, proposal_id: str | None, allow_stale: bool,
                          report: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """Clears a marker left by a proposal the server no longer knows about, keeping its work.

    The marker is only the server's reservation written where this process can see it, so the
    server decides it is stale: `allowStaleMarker` in the job means nothing holds this directory
    any more. Without this, a reservation released while the worker was down would keep blocking
    the path forever, with no proposal left anywhere to point a person at.

    Three things have to go right for that to be a real exit rather than a different wall:

    - a marker that cannot be parsed is stale too. It names no proposal, so nothing can ever match
      it, and refusing to read it would leave `rm` as the only way out;
    - whatever the abandoned proposal left in the directory goes into a stash under *its* name, not
      into the next run's diff and not into the bin. The first-run path insists on a clean tree, so
      without this the directory would simply fail one message later;
    - the stash is reported back through `report`, so the server can write the sha onto the
      proposal it belonged to. A stash nobody can name is barely better than a deletion.
    """
    try:
        marker = _load_marker(root)
    except WorkspaceGitError:
        if not allow_stale:
            raise
        _remove_marker(root)
        if report is not None:
            report["recovered"] = {"proposalId": None, **(_stash_workspace(root, {}) or {})}
        return None
    if not marker or marker.get("proposalId") == proposal_id:
        return marker
    if not allow_stale:
        raise WorkspaceGitError(f"Workspace is reserved by proposal {marker.get('proposalId')}")
    if marker.get("actionCompleted"):
        # The previous proposal finished on disk (pushed, or reset and stashed). Its marker is left
        # in place on purpose until now: it is what makes a re-sent push idempotent while the server
        # has not acknowledged it, and removing it right after the result raced the next job's
        # preflight writing a marker of its own. The server saying nobody holds the directory
        # (`allow_stale`) is the acknowledgement. There is nothing of anybody's to keep, and the abandoned-commits path below would be
        # actively wrong: after a push to the current branch HEAD *is* the delivered commit, and
        # resetting to the marker's base would roll the checkout back behind its own remote.
        _remove_marker(root)
        return None
    stale_id = str(marker.get("proposalId") or "unknown")
    stash = _stash_workspace(root, {"id": marker.get("proposalId"), "revision": marker.get("revision")})
    # The commits too, and for the same reason the reset does it: a stash covers the working tree
    # only, and leaving HEAD ahead of the remote would just move the wall one message along — the
    # first-run path below fast-forwards to the remote and cannot do that from a diverged HEAD.
    abandoned = None
    head = _git(root, ["rev-parse", "HEAD"])
    base_sha = str(marker.get("baseSha") or "")
    if base_sha and head != base_sha and _git(root, ["cat-file", "-e", f"{base_sha}^{{commit}}"], check=False) == "":
        abandoned = _keep_abandoned_commits(root, stale_id, head, base_sha)
        _git(root, ["reset", "--hard", base_sha])
    _remove_marker(root)
    if report is not None:
        report["recovered"] = {"proposalId": marker.get("proposalId"), "abandonedRef": abandoned, **(stash or {})}
    return None


def guard_workspace(path: Path, proposal_id: str | None = None, allow_stale_marker: bool = False,
                    report: dict[str, Any] | None = None) -> Path:
    """Enforce any persistent proposal marker of a Git workspace and return its top level.

    Takes no lock — see `_workspace_root`. Non-Git prepared directories keep their historical
    behaviour and simply pass through.
    """
    probe = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=str(path), text=True,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
    if probe.returncode:
        return path
    root = _workspace_root(Path(probe.stdout.strip()))
    _recover_stale_marker(root, proposal_id, allow_stale_marker, report)
    return root


def _ls_remote(root: Path, remote: str, branch: str) -> str | None:
    line = _git(root, ["ls-remote", "--heads", remote, f"refs/heads/{branch}"])
    return line.split()[0] if line else None


def _verify_remote(root: Path, remote: str, expected_url: str) -> str:
    """The remote this checkout pushes to, cross-checked against `expected_url` when there is one.

    A pipeline may pin a hosted repository, and then the URLs have to agree. A plain worker directory
    pins nothing: the remote configured in the checkout is the only statement of where it pushes, so
    it is recorded rather than compared. Either way the caller gets the URL that will actually be used.
    """
    actual = _git(root, ["remote", "get-url", remote])
    if not actual:
        raise WorkspaceGitError(f"Git remote {remote!r} has no URL")
    if expected_url and _remote_identity(actual) != _remote_identity(expected_url):
        raise WorkspaceGitError(f"Workspace remote {safe_remote_url(actual)} does not match repository {safe_remote_url(expected_url)}")
    return safe_remote_url(actual)


def preflight(path: Path, proposal: dict[str, Any], repository: dict[str, Any] | None,
              allow_stale_marker: bool = False,
              report: dict[str, Any] | None = None,
              stash_dirty: bool = True) -> tuple[Path, dict[str, Any]]:
    """Reserve/check a checkout before an agent is allowed to touch it."""
    root = Path(_git(path, ["rev-parse", "--show-toplevel"])).resolve()
    proposal_id = str(proposal.get("id") or "")
    revision = int(proposal.get("revision") or 0)
    # Empty when the pipeline pinned no repository: the checkout's own remote decides. See _verify_remote.
    expected_url = str((repository or {}).get("cloneUrl") or "")
    remote = str(proposal.get("remote") or "origin")
    if not proposal_id or revision < 1:
        raise WorkspaceGitError("Workspace Git job is missing proposal identity")
    marker = _recover_stale_marker(root, proposal_id, allow_stale_marker, report)
    if marker is None:
        dirty = _git(root, ["status", "--porcelain=v1", "--untracked-files=all"])
        if dirty and stash_dirty:
            # Not the agent's work — it was here before the run started. Refusing over it used to
            # stop the whole pipeline on a file somebody forgot to commit weeks ago; the stash keeps
            # it intact and reports where it went, which answers the same worry without the wall.
            preexisting = _stash_workspace(root, {"id": f"pre-existing before {proposal_id}"})
            if report is not None and preexisting:
                report["preexisting"] = preexisting
        elif dirty:
            raise WorkspaceGitError(
                "Managed workspace must be clean before the first proposal run"
                " (set source.workspace.stashDirty to stash it instead)",
            )
        base_sha = _git(root, ["rev-parse", "HEAD"])
        try:
            base_branch = _git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        except WorkspaceGitError as error:
            raise WorkspaceGitError("Managed workspace must start on a branch, not detached HEAD") from error
        remote_url = _verify_remote(root, remote, expected_url)
        remote_sha = _ls_remote(root, remote, base_branch)
        if not remote_sha:
            raise WorkspaceGitError(f"Local HEAD {base_sha[:12]} is not the current {remote}/{base_branch} base")
        if remote_sha != base_sha:
            # A declared worker workspace is maintained outside Agentiz, but a clean checkout
            # can safely advance to its branch tip.  Never reset: a local commit that is ahead
            # of or diverges from the remote must remain visible to its owner.
            _git(root, ["fetch", "--no-tags", remote, f"refs/heads/{base_branch}"])
            _git(root, ["merge", "--ff-only", "FETCH_HEAD"])
            base_sha = _git(root, ["rev-parse", "HEAD"])
            remote_sha = _ls_remote(root, remote, base_branch)
        if remote_sha != base_sha:
            raise WorkspaceGitError(f"Local HEAD {base_sha[:12]} is not the current {remote}/{base_branch} base")
        marker = {"proposalId": proposal_id, "baseSha": base_sha, "baseBranch": base_branch,
                  "remote": remote, "remoteUrl": remote_url, "remoteBaseSha": remote_sha,
                  "revision": revision, "treeSha": _git(root, ["write-tree"]), "commitSha": None}
        _save_marker(root, marker)
    else:
        if marker.get("proposalId") != proposal_id:
            raise WorkspaceGitError(f"Workspace is reserved by proposal {marker.get('proposalId')}")
        if proposal.get("baseSha") and marker.get("baseSha") != proposal.get("baseSha"):
            raise WorkspaceGitError("Workspace marker base SHA does not match the proposal")
        if _git(root, ["rev-parse", "HEAD"]) != marker.get("baseSha"):
            raise WorkspaceGitError("Workspace HEAD changed after the proposal started")
        _verify_remote(root, remote, expected_url)
        _git(root, ["add", "-A"])
        current_tree = _git(root, ["write-tree"])
        if proposal.get("expectedTreeSha") and current_tree != proposal.get("expectedTreeSha"):
            raise WorkspaceGitError("Workspace tree changed after the last reviewed revision")
        marker.update({"revision": revision, "treeSha": current_tree})
        _save_marker(root, marker)
    return root, marker


def record_tree(root: Path, marker: dict[str, Any], tree_sha: str, revision: int) -> None:
    marker.update({"treeSha": tree_sha, "revision": revision})
    _save_marker(root, marker)


def _stash_identity(root: Path) -> list[str]:
    """`git stash` writes commit objects, so it needs an identity the plain reset never did.

    Only supplied when the checkout has none: overriding a configured one would put Agentiz's name
    on a stash of somebody else's work.
    """
    if _git(root, ["config", "user.email"], check=False) and _git(root, ["config", "user.name"], check=False):
        return []
    return ["-c", "user.name=Agentiz", "-c", "user.email=agentiz@localhost"]


def _stash_workspace(root: Path, proposal: dict[str, Any]) -> dict[str, Any] | None:
    """Puts everything the agent left in the directory into a stash instead of deleting it.

    A reject is a verdict on a *proposal*, not on the files: whoever pressed it is saying "do not
    commit this", and had no way to know whether something in there is worth keeping. The stash is
    what makes that decision reversible — and what lets the server queue a reset on its own (a
    cancelled run, a stranded proposal) without asking anyone first.

    Ignored files stay where they are, exactly as `git clean -fd` left them before.
    """
    if not _git(root, ["status", "--porcelain=v1", "--untracked-files=all"]):
        return None
    # The server can spell this label without asking the worker, which is what makes a stash
    # findable (`git stash list`) even when the sha never made it back — an unreadable marker
    # leaves no proposal id, and only then does the label fall back to the time.
    name = proposal.get("id") or "unknown"
    revision = proposal.get("revision")
    label = f"agentiz: proposal {name}" + (f" revision {revision}" if revision else "")
    _git(root, [*_stash_identity(root), "stash", "push", "--include-untracked", "--message", label])
    # The stash *commit*, not `stash@{0}`: the positional name shifts under the next stash, and this
    # sha stays valid for `git stash apply` even after the entry is dropped.
    return {"stashSha": _git(root, ["rev-parse", "refs/stash"]), "stashMessage": label}


def _keep_abandoned_commits(root: Path, proposal_id: str, head: str, base_sha: str) -> str | None:
    """Parks HEAD under `refs/agentiz/abandoned/` when the agent committed before the reject.

    A stash covers the working tree only. Resetting over a commit would leave it reachable through
    the reflog alone — until gc, which is not a promise worth making about someone's work.
    """
    if head == base_sha:
        return None
    ref = f"refs/agentiz/abandoned/{proposal_id}"
    _git(root, ["update-ref", ref, head])
    return ref


def _remote_contains(root: Path, remote: str, branch: str, commit_sha: str) -> bool:
    """True when the remote branch has moved on *past* the commit — others pushed after us, which is fine."""
    if _git_try(root, ["fetch", "--no-tags", remote, f"refs/heads/{branch}"])[0]:
        return False
    return _git_try(root, ["merge-base", "--is-ancestor", commit_sha, "FETCH_HEAD"])[0] == 0


#: How many times a push rejected because the branch moved is rebased and retried.
PUSH_ATTEMPTS = 3


def _rebase_onto_remote(root: Path, remote: str, branch: str) -> str:
    """Puts the reviewed commit on top of whatever the remote branch has become, or refuses.

    Several roles share one branch, so the branch moving between review and delivery is the normal
    case, not an exception: refusing it stranded every approved change the moment a neighbour
    pushed first. The reviewed *change* is what was approved, and Git replays it exactly when it
    applies cleanly — the same thing a person does with `pull --rebase`. When it does not apply,
    nothing is guessed: the rebase is aborted, the commit stays as it was, and the error says so.
    """
    _git(root, ["fetch", "--no-tags", remote, f"refs/heads/{branch}"])
    upstream = _git(root, ["rev-parse", "FETCH_HEAD"])
    head = _git(root, ["rev-parse", "HEAD"])
    if _git(root, ["merge-base", upstream, head]) == upstream:
        return head
    code, output = _git_try(root, [*_stash_identity(root), "rebase", upstream])
    if code:
        _git_try(root, ["rebase", "--abort"])
        raise WorkspaceGitError(
            "Remote base branch moved and the reviewed change conflicts with it; rebase aborted,"
            f" commit {head[:12]} kept: {output[-300:]}",
        )
    return _git(root, ["rev-parse", "HEAD"])


def run_action(path: Path, job_kind: str, proposal: dict[str, Any], repository: dict[str, Any] | None) -> dict[str, Any]:
    root = _workspace_root(path)
    # A reset that cannot run is a reservation that cannot be released, so every check below
    # asks whether it applies to a *reset* before it refuses one. A reset is local, reversible
    # and idempotent: it pushes nothing, it stashes before it touches anything, and being asked
    # to release a directory this proposal no longer holds is a success, not a conflict.
    try:
        marker = _load_marker(root)
    except WorkspaceGitError:
        if job_kind != "workspace_reset":
            raise
        marker = None
    if not marker or marker.get("proposalId") != proposal.get("id"):
        if job_kind == "workspace_reset":
            return {"summary": "Workspace is no longer held by this proposal; nothing to reset",
                    "stashSha": None, "stashMessage": None, "abandonedRef": None}
        raise WorkspaceGitError("Workspace proposal marker is missing or belongs to another proposal")
    if job_kind != "workspace_reset":
        if marker.get("baseSha") != proposal.get("baseSha"):
            raise WorkspaceGitError("Workspace base SHA no longer matches the reviewed proposal")
        # Local-only: a reset neither reads nor writes the remote, and refusing to restore a
        # directory because somebody repointed `origin` would be obstruction, not safety.
        _verify_remote(root, str(proposal.get("remote") or "origin"), str((repository or {}).get("cloneUrl") or ""))
    if marker.get("actionCompleted") == "reset" and job_kind == "workspace_reset":
        stash = marker.get("stash") or {}
        return {
            "summary": f"Workspace reset to {str(marker['baseSha'])[:12]}",
            "stashSha": stash.get("stashSha"),
            "stashMessage": stash.get("stashMessage"),
        }
    if marker.get("actionCompleted") == "push" and job_kind == "workspace_commit_push":
        commit_sha = str(marker.get("commitSha") or "")
        target = str(marker.get("targetBranch") or "")
        remote = str(proposal.get("remote") or "origin")
        if not commit_sha or (_ls_remote(root, remote, target) != commit_sha
                              and not _remote_contains(root, remote, target, commit_sha)):
            raise WorkspaceGitError("Marker says push completed, but the remote branch does not contain that commit")
        return {"summary": f"Pushed {commit_sha[:12]} to {target}", "commitSha": commit_sha, "targetBranch": target}
    _git(root, ["add", "-A"])
    tree_sha = _git(root, ["write-tree"])
    expected_tree = proposal.get("expectedTreeSha")
    if job_kind == "workspace_reset":
        # Deliberately unchecked. This check exists so a commit cannot deliver something nobody
        # reviewed; a reset delivers nothing and stashes whatever it finds, so a tree that moved
        # after review is a reason to save more, never a reason to refuse and wedge the
        # directory in `reset_failed` with force as the only way out.
        pass
    elif expected_tree:
        if tree_sha != expected_tree:
            raise WorkspaceGitError("Workspace tree changed after review; refusing a destructive Git action")
    else:
        # A run that never reported a diff leaves no reviewed tree. A commit must not invent an
        # approval, but a reset is the operator discarding the directory on purpose — refusing it
        # would wedge the workspace for good, since the reservation is released only when a reset
        # completes (`AgentWorkerApiService`, proposal status "rejected").
        raise WorkspaceGitError("Workspace proposal has no reviewed tree; commit/push is blocked")

    if job_kind == "workspace_reset":
        # The marker over the proposal: it records what this checkout actually started from, and
        # the two differ exactly when the database and the disk disagree — the case where
        # trusting the database would move a directory somewhere it has never been.
        base_sha = str(marker.get("baseSha") or proposal["baseSha"])
        base_branch = str(marker.get("baseBranch") or proposal["baseBranch"])
        # Before anything moves: the stash has to be taken on the branch the work was done on.
        stash = _stash_workspace(root, proposal)
        abandoned = _keep_abandoned_commits(
            root, str(proposal.get("id")), _git(root, ["rev-parse", "HEAD"]), base_sha,
        )
        if _git(root, ["rev-parse", "--abbrev-ref", "HEAD"]) != base_branch:
            _git(root, ["checkout", "-f", base_branch])
        _git(root, ["reset", "--hard", base_sha])
        # Still needed after a stash: empty directories and anything `stash push` declined.
        _git(root, ["clean", "-fd"])
        marker["actionCompleted"] = "reset"
        if stash:
            marker["stash"] = stash
        _save_marker(root, marker)
        kept = []
        if stash:
            kept.append(f"stash {stash['stashSha'][:12]}")
        if abandoned:
            kept.append(abandoned)
        summary = f"Workspace reset to {base_sha[:12]}"
        if kept:
            summary += f"; work kept as {', '.join(kept)}"
        return {
            "summary": summary,
            "stashSha": stash["stashSha"] if stash else None,
            "stashMessage": stash["stashMessage"] if stash else None,
            "abandonedRef": abandoned,
        }

    if job_kind != "workspace_commit_push":
        raise WorkspaceGitError(f"Unknown workspace action {job_kind}")
    remote = str(proposal.get("remote") or "origin")
    mode = str(proposal.get("targetMode") or "current")
    target = str(proposal.get("targetBranch") or proposal.get("baseBranch") or "")
    commit_sha = marker.get("commitSha")
    if commit_sha:
        if _git(root, ["rev-parse", "HEAD"]) != commit_sha:
            raise WorkspaceGitError("Marker records a commit but workspace HEAD differs")
    else:
        if _git(root, ["rev-parse", "HEAD"]) != proposal.get("baseSha"):
            raise WorkspaceGitError("Workspace HEAD is not the proposal base")
        if mode == "new":
            # A new branch starts from the reviewed base, so a moved base is still worth refusing
            # there; on the current branch it is handled by rebasing below.
            remote_base = _ls_remote(root, remote, str(proposal.get("baseBranch")))
            if remote_base != proposal.get("remoteBaseSha"):
                raise WorkspaceGitError("Remote base branch moved since the reviewed diff")
            if not target:
                raise WorkspaceGitError("New target branch is empty")
            if _ls_remote(root, remote, target):
                raise WorkspaceGitError(f"Target branch {target} already exists")
            _git(root, ["checkout", "-b", target, str(proposal["baseSha"])])
        elif _git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]) != proposal.get("baseBranch"):
            raise WorkspaceGitError("Current-branch delivery is no longer on the original branch")
        _git(root, ["commit", "-m", str(proposal.get("commitMessage") or "Agentiz change")])
        commit_sha = _git(root, ["rev-parse", "HEAD"])
        marker["commitSha"] = commit_sha
        marker["targetBranch"] = target
        _save_marker(root, marker)

    destination = target if mode == "new" else str(proposal.get("baseBranch"))
    args = ["push"] + (["-u"] if mode == "new" else []) + [remote, f"HEAD:refs/heads/{destination}"]
    if mode == "new":
        _git(root, args)
    else:
        for attempt in range(PUSH_ATTEMPTS):
            rebased = _rebase_onto_remote(root, remote, destination)
            if rebased != commit_sha:
                commit_sha = rebased
                marker["commitSha"] = commit_sha
                _save_marker(root, marker)
            code, output = _git_try(root, args)
            if not code:
                break
            if attempt == PUSH_ATTEMPTS - 1:
                raise WorkspaceGitError(f"git push failed after {PUSH_ATTEMPTS} attempts: {output}")
    if mode == "new":
        _git(root, ["checkout", "-f", str(proposal.get("baseBranch"))])
    marker["actionCompleted"] = "push"
    marker["targetBranch"] = destination
    _save_marker(root, marker)
    return {"summary": f"Pushed {commit_sha[:12]} to {remote}/{destination}",
            "commitSha": commit_sha, "targetBranch": destination}


# --- A task's own directory (`source.workspace.perTask`) ------------------------------------------

TASK_WORKSPACE_MARKER = "agentiz-task-workspace.json"


def _task_marker_path(root: Path) -> Path:
    path = Path(_git(root, ["rev-parse", "--git-path", TASK_WORKSPACE_MARKER]))
    return path if path.is_absolute() else root / path


def prepare_task_workspace(directory: Path, clone_from: Path) -> bool:
    """Creates a task's own directory as a clone of the role directory, once. True if it was created.

    The clone is local (fast, nothing over the network for the objects) and then made to look like a
    checkout of the *remote*, not of the role directory: every remote of the role directory is copied
    with its URL, and the branch is reset to the remote's head — the role directory may carry local
    commits of its own, and inheriting them would fail the preflight's "local HEAD is the remote
    base" check on the very first run. A marker in `.git` is what later lets `remove_task_workspace`
    tell this directory from one somebody maintains by hand. A clone that fails halfway is removed,
    so the next attempt starts clean instead of tripping over half a checkout.
    """
    if directory.exists():
        return False
    base = Path(_git(clone_from, ["rev-parse", "--show-toplevel"])).resolve()
    branch = _git(base, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    directory.parent.mkdir(parents=True, exist_ok=True)
    try:
        _git(directory.parent, ["clone", "--quiet", "--branch", branch, str(base), str(directory)])
        remotes = [name for name in _git(base, ["remote"]).splitlines() if name.strip()]
        for name in remotes:
            url = _git(base, ["remote", "get-url", name])
            if name == "origin":
                _git(directory, ["remote", "set-url", "origin", url])
            else:
                _git(directory, ["remote", "add", name, url])
        for key in ("user.name", "user.email"):
            value = _git(base, ["config", "--local", key], check=False)
            if value:
                _git(directory, ["config", key, value])
        upstream = "origin" if "origin" in remotes else (remotes[0] if remotes else "")
        if upstream:
            _git(directory, ["fetch", "--no-tags", upstream, f"refs/heads/{branch}"])
            _git(directory, ["reset", "--hard", "FETCH_HEAD"])
            _git(directory, ["branch", f"--set-upstream-to={upstream}/{branch}"], check=False)
        _task_marker_path(directory).write_text(json.dumps({"cloneFrom": str(base), "branch": branch}, indent=2) + "\n")
    except Exception:
        shutil.rmtree(directory, ignore_errors=True)
        raise
    return True


def remove_task_workspace(directory: Path, task_workspace: dict[str, Any]) -> dict[str, Any]:
    """Deletes a task's own directory after its pull request was merged — or refuses, keeping it.

    The server has already established the merge; what only this machine can know is whether the
    directory holds anything that is *not* in it. So it refuses on uncommitted changes, a stash, or a
    commit that no remote branch and not the pushed commit contain. It also refuses anything that is
    not provably a task directory (no marker, the role directory itself, outside the worker's roots):
    a wrong path in a database row must never become `rm -rf` of somebody's checkout. A directory
    that is already gone is a success — the removal is idempotent.
    """
    if not directory.exists():
        return {"summary": f"Папки {directory} уже нет"}
    resolved = directory.resolve()
    base = str(task_workspace.get("basePath") or "")
    if base and resolved == Path(base).resolve():
        raise WorkspaceGitError(f"Refusing to remove {resolved}: it is the role directory, not a task directory")
    roots = [Path(str(root)).resolve() for root in task_workspace.get("workspaceRoots") or []]
    if roots and not any(resolved != root and resolved.is_relative_to(root) for root in roots):
        raise WorkspaceGitError(f"Refusing to remove {resolved}: it is outside the worker's workspace roots")
    probe = subprocess.run(["git", "rev-parse", "--show-toplevel"], cwd=str(resolved), text=True,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False)
    if probe.returncode or Path(probe.stdout.strip()).resolve() != resolved:
        raise WorkspaceGitError(f"Refusing to remove {resolved}: it is not the top of a Git checkout")
    if not _task_marker_path(resolved).is_file():
        raise WorkspaceGitError(f"Refusing to remove {resolved}: no {TASK_WORKSPACE_MARKER}, not a task directory")
    dirty = _git(resolved, ["status", "--porcelain=v1", "--untracked-files=all"])
    if dirty:
        raise WorkspaceGitError("Task directory has uncommitted changes; kept:\n" + "\n".join(dirty.splitlines()[:10]))
    if _git(resolved, ["stash", "list"]):
        raise WorkspaceGitError("Task directory has stashed work (git stash list); kept")
    pushed = str(task_workspace.get("pushedCommitSha") or "")
    exclude = ["--not", "--remotes"] + ([pushed] if pushed and _git(resolved, ["cat-file", "-e", f"{pushed}^{{commit}}"], check=False) == "" else [])
    unpushed = _git(resolved, ["rev-list", "--branches", *exclude])
    if unpushed:
        raise WorkspaceGitError(f"Task directory has {len(unpushed.splitlines())} commit(s) on no remote branch; kept")
    shutil.rmtree(resolved)
    return {"summary": f"Папка задачи {resolved} удалена после слияния PR"}
