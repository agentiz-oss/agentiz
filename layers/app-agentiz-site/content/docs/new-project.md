---
title: A project from scratch
order: 15
description: From an empty machine to an agent committing into its own GitHub repository — the whole path, through the tool API.
---

This page starts from nothing: no project in Agentiz, no folder on the worker, no repository on
GitHub. At the end there is a project whose tasks are run by an agent in a directory on your
worker, committed and pushed to a repository the agent itself published.

Everything below is a call to the [tool API](/docs/api); the same steps can be clicked through in
the panel. Nothing here is a special "bootstrap" mechanism: the project is built from the same
pieces as any other. The one thing the server cannot do — create the repository and its first
commit — is given to the agent as an ordinary task, because only the agent sits in that folder.

## Before you start

You need four things in place once; after that every new project takes only the steps below.

1. **A running server** with the tool API on — `MCP_ENABLED=true` and a key
   ([Getting started](/docs/getting-started)).
2. **A connected worker** that is *online*, with the agent CLI logged in
   ([Connect a worker](/docs/getting-started#worker)). Note its id:

   ```bash
   export AGENTIZ=https://agentiz.example.com
   export KEY=...        # MCP key
   call() { curl -s -H "X-Mcp-Key: $KEY" -H 'Content-Type: application/json' -d "$2" "$AGENTIZ/mcp/call/$1"; }

   call agentiz.workers '{}'
   ```

3. **A GitHub connection** in the panel (**Integrations → GitHub**). It is how Agentiz sees the
   repository later. Check it:

   ```bash
   call agentiz.repositories '{"limit":1}'    # connections[].username, authorityMounted: true
   ```

4. **The GitHub CLI on the worker, logged in as the worker's Unix user**, under the same account
   as the connection (or one whose organisations the connection can see):

   ```bash
   sudo -u <worker-user> -i gh auth login
   sudo -u <worker-user> -i gh auth setup-git
   ```

   `gh auth setup-git` matters as much as the login: before every committing run the worker asks
   the remote over plain `git` whether its branch is current, and without a credential helper that
   check fails even though `gh` itself can push.

Below, `$WORKER` is the worker id and `/srv/projects/hello` is the folder the project will live
in. Pick any absolute path the worker's user may write to.

## 1. The project and a role

```bash
call agentiz.manage '{"entity":"project","operation":"create",
  "values":{"name":"Hello","slug":"hello","description":"Started from scratch"}}'
# → id; below it is $PROJECT

call agentiz.manage '{"entity":"role","operation":"create","values":{
  "projectId":"'$PROJECT'","key":"developer","title":"Developer",
  "systemPrompt":"You are a careful software engineer. Work only inside the current directory.",
  "config":{"executor":"openhands-acp","acpCommand":["npx","-y","@agentclientprotocol/claude-agent-acp"]}}}'
```

## 2. Let the worker serve the project

```bash
# Which projects this worker takes jobs for (omit the call if it already takes every project).
call agentiz.manageWorker '{"operation":"setAllowedProjects","workerId":"'$WORKER'",
  "allowedProjectIds":["'$PROJECT'"]}'

# Which folders it may push from. This REPLACES the list — include the roots it already has.
call agentiz.manageWorker '{"operation":"setGitPushRoots","workerId":"'$WORKER'",
  "gitPushRoots":["/srv/projects"]}'
```

The right to push is never part of a pipeline: it belongs to the machine, because the folder
holds that machine's credentials. If you want only this project to be able to point at the
folder, also declare it with `setWorkspaces` and `projectId` (that call replaces the whole list
too — read the current one with `agentiz.workerDetails` first).

## 3. Two pipelines on the same folder

The first run happens in an empty folder that is not a git repository yet, and a committing run
needs a real checkout. So the project gets two pipelines pointing at one directory:

- **bootstrap** — `createIfMissing`, final action `none`. With nothing to commit the worker skips
  every git check and simply creates the folder. It is matched by the tag `bootstrap`.
- **working** — the default, final action `commit`. Every ordinary task lands here.

A task picks its pipeline by **tags**: a pipeline whose `matchTags` share a tag with the task wins,
otherwise the project's default is used.

```bash
call agentiz.manage '{"entity":"pipelineSpec","operation":"create","values":{
  "projectId":"'$PROJECT'","name":"Bootstrap","matchTags":["bootstrap"],"isDefault":false,
  "spec":{
    "source":{"kind":"worker_workspace","workspace":{
      "workerId":"'$WORKER'","path":"/srv/projects/hello","createIfMissing":true}},
    "stages":[{"order":1,"role":"implement","agentRoleKey":"developer","runtime":{"mode":"host"}}],
    "finalAction":{"type":"none"}}}}'

call agentiz.manage '{"entity":"pipelineSpec","operation":"create","values":{
  "projectId":"'$PROJECT'","name":"Develop","isDefault":true,
  "spec":{
    "source":{"kind":"worker_workspace","workspace":{
      "workerId":"'$WORKER'","path":"/srv/projects/hello"}},
    "stages":[{"order":1,"role":"implement","agentRoleKey":"developer","runtime":{"mode":"host"}}],
    "finalAction":{"type":"commit","requireApproval":true,
      "targetBranch":{"mode":"new","prefix":"agentiz/"},
      "commitMessageTemplate":"{{title}}\n\n{{summary}}"}}}}'
```

Both pipelines must run their stages on the host (`runtime.mode: "host"`) — a container would not
see the worker's folder. `agentiz.pipelineSpecSchema` with `projectId` returns the full shape, the
project's role keys and the worker's push roots, if a call is refused.

## 4. The bootstrap task: the agent creates the repository

```bash
call agentiz.manage '{"entity":"task","operation":"create","values":{
  "projectId":"'$PROJECT'","externalId":"local:bootstrap","title":"Create the repository","tags":["bootstrap"],
  "description":"In the current directory:\n1. Create a minimal skeleton: README.md and a .gitignore.\n2. git init -b main and commit everything.\n3. gh repo create <owner>/hello --private --source . --remote origin --push\n4. gh auth setup-git\nLeave the working tree clean and stay on main. Print the repository URL at the end."}}'
# → $TASK

call agentiz.runTask '{"taskId":"'$TASK'"}'
# → runId; follow it:
call agentiz.runDetails '{"runId":"<runId>"}'
```

`externalId` is required: it is the task's id in its tracker, and for a task that lives only in
Agentiz any string will do — the panel itself writes `local:<something>`.

Describe in the task what the project should start with — an empty skeleton, or a first version
of the code. Whatever it is, the three things at the end are what the next pipeline needs: all of
it committed, the default branch checked out, and `origin` pointing at the new repository.

## 5. Link the repository

```bash
call agentiz.manageRepositories '{"operation":"link","projectId":"'$PROJECT'",
  "pathWithNamespace":"<owner>/hello","isPrimary":true}'
```

Agentiz has never seen this repository, so the call first syncs the GitHub connections and then
links it. The answer says `"synced": true`. A webhook is installed with the link, so pushes and
CI results reach the project's [workflows](/docs/workflows).

Optional: put the repository's id (`repository.id` from the answer) into the working pipeline as
`source.repositoryId`. The worker then also checks that the folder's `origin` still points at
that repository before every run.

## 6. Ordinary tasks

From here on, any task without the `bootstrap` tag runs on the working pipeline:

```bash
call agentiz.manage '{"entity":"task","operation":"create","values":{
  "projectId":"'$PROJECT'","externalId":"local:hello-cli","title":"Add a hello-world CLI","description":"..."}}'
call agentiz.runTask '{"taskId":"<id>"}'
```

With `requireApproval: true` the diff waits in the **Inbox**; applying it commits to a new
`agentiz/…` branch and pushes it. You can deactivate the bootstrap pipeline now
(`"isActive": false`) or keep it for a second project directory.

## When something stops

| Symptom | Cause |
| --- | --- |
| Bootstrap run fails with `job workspace directory does not exist` | `createIfMissing: true` is missing from the bootstrap pipeline. |
| The bootstrap task ran on the working pipeline and failed its git checks | The task has no `bootstrap` tag, or the bootstrap pipeline has no `matchTags`. |
| The agent's `gh repo create` fails | `gh` is not logged in as the worker's Unix user — logging in under your own account does not count. |
| `link` answers `not_found: no connection sees repository … even after a sync` | The repository was published under an account or organisation the GitHub connection cannot see. `agentiz.repositories` lists the connections. |
| `link` answers `ambiguous` | Two connections see the repository — pass `connectionId`. |
| The first working run fails before its first stage | The folder is dirty, not on a branch, or the worker's `git` has no credentials (`gh auth setup-git`). The run's log names the failing check. |
| The run is refused with a push-permission error | The folder is not under the worker's `gitPushRoots`. |
