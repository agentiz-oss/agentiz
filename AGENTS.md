# Agentiz development notes

- Documentation index: [`docs/README.md`](docs/README.md).
- Work journal: after finishing a piece of work, write what was done into a file in
  [`docs/journal/`](docs/journal/) (one file per piece of work, name it `YYYY-MM-DD-<slug>.md`):
  what was asked, what was actually changed and where, what was checked and what was left out.
  The directory itself is tracked (via `.gitkeep`), its contents are **git-ignored** — the journal
  is local working memory, not repository documentation. Anything that has to survive for other
  people belongs in `docs/` or in these notes instead.
- Guides for junior teammates: [`docs/guides/`](docs/guides/) holds the **explanatory** half of the
  documentation — one file per subject, written in Russian like the rest of `docs/`, tracked in git
  (unlike the journal). Write or update one whenever a piece of work establishes or relies on an
  approach a newcomer could not infer from the code: how a part of the system is put together, why
  it is built that way, which seam to touch for a given kind of change, and how to tell what broke.
  Address a developer who knows the stack but not this repository. Two rules keep them useful:
  describe the **approach**, not the change — a guide is not a diff retold, so no "added X, renamed
  Y", and it must still be true after the next feature; and name the concrete places (files,
  collections, tables, endpoints) that the abstract description maps onto, otherwise a reader
  cannot act on it. A guide that grows into a step-by-step procedure for one deployment belongs in
  `docs/` next to `deploy-debug-guide.md` instead. Every new file gets a line in
  [`docs/README.md`](docs/README.md) — that index is the only way anybody finds it. Short bullets
  about invariants stay **here**, in these notes; `docs/guides/` is for the long form that would
  drown them.
- **Resumable uploads** (`lib/resumableUploads.ts`, guide `docs/guides/mobile-uploads.md`): the phone's
  «Загрузки» sends a file in chunks into a disk session (`<attachmentsRoot>/_uploads/<id>`); the server's
  `offset` is the only truth, a wrong offset answers 409 with the real one, and the last chunk becomes an
  ordinary attachment through `storeAttachmentFile`. The cap is `AGENTIZ_UPLOAD_MAX_BYTES`, not the 25 MB
  of the one-shot endpoint. No table on purpose — sessions are scratch space swept after 7 days.
- **Prefetching task files to phones** (`lib/attachmentPrefetch.ts`, guide `docs/guides/mobile-prefetch.md`):
  a model hook on `AgentTaskAttachment` debounces per task, waits for worker files to be pulled, then
  `dispatchPrefetch` → `ActivityNotifier.prefetch` → a **data-only** push (`type=prefetch`; iOS
  `apns-push-type: background` + priority 5, Android `HIGH`). It is deliberately not an activity: no
  feed row, no notification policy, nothing shown. Never a promise — iOS may not deliver it, so the
  viewer always still downloads on open. The cache's retention rules live in the client
  (`AttachmentCache`), not on the server.
- **Task dependencies** (`services/TaskDependencyService.ts`, guide `docs/guides/task-dependencies.md`).
  A task with an unmet `agentiz_task_dependencies` edge is dropped by every `agentiz.task.trigger`
  **before** rounds are counted, and is started only by `agentiz.task.released`, emitted once by a
  conditional `releasedAt` latch — so a graph that starts work needs a `released` input beside
  `created`. A task created with `waitsFor` is written with its edges in one transaction, and the
  `created` event waits for the commit (`@AfterCreate` uses `afterCommit`): never create a task and
  add its edges in two steps. Status writes that bypass instance hooks are caught by the minute sweep.
- **Neighbouring branches and worktrees are merged, not forgotten.** Several sessions work here at
  once, each in its own branch or worktree, and finished work has repeatedly stayed behind in them —
  committed but never pushed, or pushed to a branch nobody merged. At the start of a piece of work
  and again before every push to `main`: `git fetch origin && git worktree list`,
  `git branch -a --no-merged origin/main`, `git log --oneline origin/main..main` (a local `main`
  ahead of the remote — `/prj/agentiz` itself usually is), and `git submodule status` plus the same
  checks inside `mobile-client` and the `local_modules/*` submodules. Try to merge each of them into
  `main` — cherry-pick or rebase onto `origin/main` in a separate worktree, never by resetting
  somebody's checkout — run `npm run build` and the affected tests, and push them together with your
  own work; after pushing a submodule, bump its pin here. What does not merge cleanly, does not
  build, or is **uncommitted** work of another session is not dropped and not committed on its
  behalf: list it in your report (where, which commits, why left) so a person decides.
- Run the server with `npm run dev` (TSX).
- Run `npm run build` after TypeScript changes.
- Local application layers: `layers/app-agentiz` (core), `layers/app-agentiz-gitlab-integration`,
  `layers/app-agentiz-github-integration`, `layers/app-agentiz-mobile-api`, `layers/app-agentiz-site`
  (the public site).
- Repositories are a **core** concept: `AgentGitConnection` / `AgentRepository` /
  `AgentProjectRepository` live in `app-agentiz`, and a provider layer supplies only the OAuth
  dialect plus a `GitConnectionAuthority` (token renewal + repository mirroring). Do not add
  per-platform repository tables — a repository id has to mean the same thing to the runner
  allowlist, the job snapshot and the stored diff.
- A new layer must be added to `tsconfig.json` **and** `tsconfig.runtime.json` includes — tsx only
  applies `experimentalDecorators` to files matched by the runtime config, otherwise the app fails
  to load with "Decorators are not valid here".
- Layers talk to each other through app-manager collections (`@Collection` / `@CollectionHandler`),
  not direct imports — see `notes/app-layers/` before adding a cross-layer extension point.
- `adminizerMiddlewares` routes are always prefixed with Adminizer's `routePrefix` (`/dashboard`).
  A machine-facing API must be mounted on `this.appManager.app` in `mount()` instead — that is why
  the Worker API lives in `layers/app-agentiz/lib/workerApiRouter.ts`.
- A permission decision is written **only** as `await accessRightsHelper.checkPermission(token, user)`
  (or `checkAnyPermission`). Adminizer froze the older `hasPermission`/`enoughPermissions` at a
  synchronous, fail-closed signature *forever* and marked them `@deprecated`: they cannot await a
  contextual token's `check`, so they deny it silently while compiling and type-checking fine —
  which is why `layers/app-agentiz/lib/deprecatedAccessApi.test.ts` fails the build on either name
  rather than trusting anyone to remember. (The pair was briefly `async` in `5.1.0-build.24`, and a
  missing `await` made every such check return a truthy pending promise — three real holes here.
  The freeze is the fix, so the names are not coming back.) `hasStaticPermission` /
  `enoughStaticPermissions` are the legal escape where awaiting is genuinely impossible — there is
  no such place in our layers today; choosing one means writing down why next to the call and that
  a contextual token is denied there. The same pair lives on three surfaces and the rule covers all
  three: `adminizer.accessRightsHelper`, `AppRuntimeAccessRights` (`runtime.accessRights`) and
  `AppAiAssistantContext`. Note that `WorkflowHost.checkPermission` in
  `layers/app-agentiz/lib/workflow/host.ts` is an unrelated method of the workflow engine. Where a
  *local* interface has to restate one of these signatures (as `mobileAssistantWebviewRouter.ts`
  does), it must name the Adminizer version it was copied from: the compiler checks the call
  against the copy, so such an interface survives an upgrade in silence.
  What this rule does **not** cover is the *project* half of a decision, because Adminizer cannot
  answer it: both pairs read `user.groups` — **global** groups — and a project role deliberately
  never lands there. See the bullet below.
- Access to anything belonging to a project is three separate mechanics and they must not be
  confused (long form: [`docs/guides/project-access.md`](docs/guides/project-access.md)). **Which
  rows** are visible is one `accessGraph` declaration in `config/adminizer.ts` — root `AgentProject`,
  membership `AgentProjectMember` (project × person × role group), 15 models reaching it through
  `parent` *association aliases*; it lives entirely inside adminizer's `DataAccessor`, so it covers
  the panel's generic CRUD, its pickers and the assistant's skills, and covers our own routes, the
  mobile API, MCP and the Worker API **not at all**. **Which actions** are allowed is ours and is
  answered only by `lib/access/projectAccess.ts` (`can` / `assertCan` / `projectIdsForUser` /
  `recipientsForProject` / `tokensInProject`); `checkPermission` stays for global tokens and cannot
  answer a project question. **Whether the section opens at all** is the ordinary CRUD-token gate in
  the person's own groups — the upper bound the graph narrows and never widens (symptom of missing
  it: the section renders *without fields*; an empty list with live fields is missing membership
  instead). Panel routes therefore guard themselves — `requirePanelUser` + `guardProject` from
  `lib/access/panelGuard.ts` in every handler, list endpoints filtered by `projectIdsForUser` —
  because `adminizerMiddlewares` mount before Adminizer's policies. Four things break silently here:
  a token written in any but **lower case** passes the graph (case-insensitive) and fails the global
  check (case-sensitive), giving "видит список, но не входит в раздел" with nothing logged; the graph
  never reads `ownerId`, so every owner needs a membership row and `@AfterCreate` on `AgentProject`
  writes it **in the creating transaction**; a model named in `include` but not registered by
  `generateAdminizerModelConfig` is left outside with only a warning; and `grantsToken` in
  `projectAccess.ts` is a hand copy of adminizer's (its `shared.ts` is outside the package `exports`)
  whose divergence produces neither an error nor a failing test. The catalogue of tokens and the
  role ladder — each step containing the previous one whole — live in `lib/access/tokens.ts` and
  nowhere else (same discipline as `activityTypes.ts` / `hookEnv.ts`); the role groups and owner
  rows are sown idempotently from `mount()` rather than the migration, because migrations do not run
  in development. `AgentProjectMember` itself stays **outside** the graph, closed by the global
  `agentiz-project-members` token: inside it, the row set would decide its own visibility.
- A `PipelineSpec` is an entity of **its** project and never moves: `projectId` is refused on update
  (`@BeforeSave` on the model — the only place all four write paths pass through: MCP `agentiz.manage`,
  Adminizer CRUD, the panel editor, the assistant's `create_model_record`). Its stages already resolve
  `agentRoleKey` among that project's roles only, and `resolveSpecForTask` never looks outside
  `task.projectId`. The half that used to leak was the **directory**: a worker's declared workspace can
  now carry `projectId` (`setWorkspaces`), and then only that project's specs may name it — by
  `workspaceKey` *or* by its path, since a spec rewritten to the bare path would otherwise walk around
  the binding. Checked twice, in `lib/workspaceOwnership.ts`: when the spec is saved, and again in
  `AgentPipelineService.resolveWorkspace` at queue time, because an operator can bind a directory long
  after a spec was written. A declaration without `projectId` stays shared — that is the pre-existing
  behaviour, not an oversight. The reason it matters is the reservation: a workspace proposal is keyed
  by worker+path and knows nothing about projects, so one project's `waiting_review` used to block
  every run of the other project pointed at the same directory.
- Linking a repository to a project goes through `lib/git/projectRepositoryLinks.ts`, shared by
  the panel's repositories screen and MCP `agentiz.manageRepositories` (long form:
  [`docs/guides/project-bootstrap-mcp.md`](docs/guides/project-bootstrap-mcp.md)). Creating a
  repository on the platform is deliberately absent from the server: an agent on the worker does
  it with `gh` from the directory it already works in, and the server then syncs the connection
  and links by `owner/name`.
- Two separate collections own the two halves of "external system": `gitProviders` (where code
  lives) and `taskManagers` (where tasks come from). A project can mix them freely.
- Shared mutable registries must live on a `Symbol.for` global: under tsx a module can be
  instantiated twice (ESM + CJS graphs) and plain module state silently splits in two.
- Codex subscription quota is read only through the logged-in ChatGPT CLI's public
  `codex app-server` surface on the worker; never read or forward `~/.codex` credentials. API-key
  mode has no subscription window, and `POKERS` must not gain Codex without separately proving
  its reset semantics.
- A pipeline's `spec.source` decides what a run works on: `repository` (default) resolves through a
  git provider, `worker_workspace` runs in a directory on one worker and pins the job to it via
  `AgentRunJob.requiredWorkerId`. The directory is named either by `workspaceKey` (declared ahead of
  time on the worker via `setWorkspaces`, expected to already exist) or by `path` (an absolute path
  given directly in the spec; `createIfMissing` lets the worker create it — see `resolve_workdir` in
  `worker/src/agentiz_worker/main.py`). Exactly one of the two is set — validated in
  `PipelineSpecValidation.ts`, not the JSON schema, since Ajv cannot express "exactly one of".
  Whether a run may `commit`/`push` from that directory is **never** a spec property: the worker
  record carries the grant (`AgentWorker.gitPushRoots` path prefixes, or `git.pushEnabled` on a
  declared workspace, which is also the only way to name a remote other than `origin`). Both forms
  resolve through `lib/workspaceGit.ts`, checked at queue time in `AgentPipelineService`, not in
  `PipelineSpecValidation` — the grant can be withdrawn long after a spec was saved. A hosted
  repository is **not** required for that push: `source.repositoryId` is optional for
  `worker_workspace` + `commit`, and pinning one only adds the check that the checkout's remote still
  matches its `cloneUrl` (`_verify_remote` in `worker/src/agentiz_worker/workspace_git.py`).
  Work already sitting in that directory when a run starts is **not** the agent's, and by default
  the worker stashes it (`source.workspace.stashDirty`, absent = true) instead of refusing to start
  — a file somebody forgot to commit used to stop the whole pipeline, and would otherwise land in
  the run's diff as the agent's own. The sha is reported back as `preexistingStash` and logged on
  the run; `stashDirty: false` restores the refusal for a directory whose contents must not move
  without a human looking first.
  "One directory, one job" is decided by the **server alone** (long form:
  [`docs/guides/worker-workspaces.md`](docs/guides/worker-workspaces.md)): `AgentRunJob.workspaceKey`
  (`<workerId>:<normalized path>`, derived from the snapshot by a model hook) is filtered in the
  claim's SQL, and the worker takes **no lock** — its `flock` used to outlive the result by the
  second the process needed to leave, and the push that result queued failed in that second as
  `push_failed`, holding the directory for hours. The worker's side of the contract is to report its
  result as the **last** thing it does in the directory; a completed-action marker is left for the
  next job to clear under `staleMarkerAllowed`, never removed after the result. A delivery job's
  failure marked `errorClass: "transient"` is re-queued by the server (30 s / 2 min / 10 min,
  `transientRetries`) instead of becoming `push_failed`. `AgentWorker.workspaceRoots` grants
  nothing: a directory outside them still runs and is named in a warning. `source.workspace.perTask`
  gives a task its own clone `<root>/<key>--<task>` (`AgentTaskWorkspace`), removed by a
  `workspace_remove` job only after the **platform** says its PR is merged — never inferred from git
  (squash merges leave no ancestry) — and the worker refuses the removal if anything there is not pushed.
  Anything filtering the job queue must be added to **both** claim sites —
  `AgentWorkerApiService.claim()` and `AgentWorkerQueueService.claimLocalJob()` — and as a column,
  not a `snapshot` field: the queue filters in SQL under `FOR UPDATE SKIP LOCKED`, and JSON filtering
  differs between the postgres and sqlite deployments.
- A server restart must not kill runs in flight. A lease is 60 s, so after any outage longer than
  that every lease is expired while its worker is alive and retrying; for
  `AGENTIZ_LEASE_RESTART_GRACE_MS` (5 min) after process start such a lease is honoured and the
  reaper reclaims nothing (`lib/leaseGrace.ts`). Any new lease-expiry check goes through
  `leaseExpired()`, never a bare `lockedUntil < now`. The worker's half: heartbeats keep retrying,
  and the result and stage milestones (`emit`, `retry=True`) are retried for ~14 min
  (`RESULT_RETRY_DELAYS_SEC`) — a bare post that raises ends the job.
- A pipeline's `spec.hooks` runs a bash/node script before the first stage and after the last one,
  in the same directory the agent works in. Values reach a script as `AGENTIZ_*` **environment
  variables**, never substituted into the script text — task titles come from an external tracker,
  so text substitution would make every title a command. The variable catalogue lives in
  `layers/app-agentiz/lib/hookEnv.ts` and is the single source read by the server (builds the
  values), the worker (exports them) and the admin editor (completion and lint); adding a variable
  anywhere else silently splits those three apart.
- The prompt a stage's agent actually receives is assembled on the **worker**,
  `worker/src/agentiz_worker/prompt.py`, out of the job snapshot's `conversation` — the thread the
  server froze at queue time in `AgentPipelineService.conversationForRun` (`primaryPrompt` = the
  comment the run was started from, `messages` = the discussion up to it, `priorRuns` = earlier
  runs' summaries and stage outputs). The trigger comment goes **last** and is named as the current
  instruction, with the task title/description left above it as background: a run started from a
  comment has to continue the task, not redo it. With no `conversation` in the job the text is
  byte-identical to `systemPrompt` + title + description, so old snapshots and role prompts written
  against that shape are unaffected. This was broken from the day the human-comment trigger landed
  until 2026-08-20 — the server wrote the thread into every snapshot and the worker read none of
  it, and the only consumer was the in-process `StubAgentExecutor`, which prod never runs
  (`localWorkerEnabled: false`). Data being present in the snapshot is not evidence that anyone
  reads it, and the worker is a **separate deploy** (`worker-release.yml`, tags `worker`/`worker-v*`).
- Task attachments (files/photos on a task): metadata in `AgentTaskAttachment`, bytes on disk under
  `data/task-attachments` (the volume prod already mounts; `AGENTIZ_ATTACHMENTS_DIR` overrides) —
  all disk access goes through `layers/app-agentiz/lib/taskAttachments.ts`, and the on-disk path is
  built from ids, never from the uploaded name. Upload from the panel is a **raw body** POST to
  `/dashboard/agentiz-tasks/attachments` (query carries `taskId`/`fileName`, one file per request —
  the panel's global parsers only touch JSON/urlencoded, so no multipart dependency), and that
  route must stay **first** in `taskRoutes`: the middleware dispatcher runs every prefix match in
  registration order. The attachment endpoints check the panel session themselves
  (`requirePanelUser`) because the `adminizerMiddlewares` dispatcher runs **before** Adminizer's
  auth policies — the rest of that surface is JSON reads/tracker writes and predates this. To the
  run they travel as metadata only: `buildSnapshot` freezes `task.attachments` (like the
  conversation — a file uploaded later belongs to the next run), the worker downloads bytes through
  the leased `POST /jobs/:jobId/attachments/:attachmentId` (404 = deleted meanwhile ⇒ skip with a
  warning; sha256 mismatch ⇒ fail), lays them out in `<workspace>/<jobId>/task-files/` — **outside**
  the working tree, or they would land in the run's diff and break the next clean-tree preflight —
  and names the directory to hooks as `AGENTIZ_TASK_FILES_DIR` and to the agent as an
  `# Attached files` prompt block (`attachments_block` in `prompt.py`). Docker stages don't get the
  paths: the container has its own tree, and a host path in the prompt would be a lie there. The
  mobile app writes through the **same** helper (`MobileTaskService.addAttachment`, routes under
  `/tasks/:id/attachments` in `mobileApiRouter.ts`), also as a raw body — so a photo from a phone
  and a file from the panel are one thing to the snapshot and to the worker. Scope there is the
  task, like every mobile run endpoint: a foreign attachment id answers 404, never 403.
- A task attachment may be a **file on a worker** (`AgentTaskAttachment.source = 'worker'`, long
  form: [`docs/guides/worker-files.md`](docs/guides/worker-files.md)): an agent names paths in its
  run's directory (`files` in `POST /requests`, `POST /tasks/:id/files` of the Agent API) and the
  server pulls the bytes only when somebody opens one, caches them 48h, then deletes them and keeps
  the row. The pull is a queue in the row (`fetchState`) served by a **thread** of the worker's main
  process (`file_fetch.py`, `POST /file-fetches/claim`), never a job — a job waits for a slot behind
  hours of agent work. Every reader of attachment bytes goes through `ensureAttachmentBytes` /
  `sendAttachment` (`lib/workerFiles.ts`), never `attachmentDiskPath` directly — the latter reads
  nothing for a file not pulled yet, and `sendAttachment` is also what answers `Range`, without
  which iOS plays no video. The root is the job snapshot's workspace, never the agent's word, and
  the path is checked on both sides (the worker resolves symlinks and refuses `.git`/`.env*`/`.ssh`).
- A manual launch may overrule the pipeline in three ways, and all three live in one place —
  `AgentRun.executorOverride` (`AgentRunExecutorOverride`), normalized by `normalizeRunOverride` in
  `layers/app-agentiz/lib/harnessCatalog.ts` for every entry point (panel `runTask`, mobile
  `POST /tasks/:id/run`, MCP `agentiz.runTask`): the **runner** (`workerId` + `executorKey`, which
  is also a worker pin — only that machine has that executor installed), the **model**, and the
  **reasoning level** (`low|medium|high|xhigh`, Codex's `reasoning_effort` vocabulary). Model and
  level pin nothing and apply to every stage of the run; a per-stage model still belongs in
  `spec.stages[].model`. Precedence is resolved once, in `buildSnapshot`: launch → stage → role.
  What the dialog offers and what it gets untouched comes from `lib/runOptions.ts`
  (`buildRunOptions`), read by both the panel task detail and mobile `GET /tasks/:id/run-options` —
  the model/level catalogue in `harnessCatalog.ts` is **advisory UI vocabulary**, never a whitelist,
  because the ACP server decides what it accepts and a new model id must not need a server release.
  The level is applied on the **worker** (`reasoning_settings` in `worker/src/agentiz_worker/main.py`),
  differently per harness because it is not an ACP field: codex takes it inside the model id
  (`gpt-5.5/high`, split by openhands-sdk into `reasoning_effort`) and therefore needs a model,
  claude has no such option and gets `MAX_THINKING_TOKENS` in the CLI subprocess's environment —
  set around the stage and restored after it, since stages share the worker process. Anything else
  warns into the run log instead of silently ignoring what a person asked for.
- A stage's `model` (`spec.stages[].model`) overrides the model of the `AgentRole` it names, for
  that stage only — absent falls back to `AgentRole.model`, unchanged from before this field
  existed. It flows through `AgentPipelineService.buildSnapshot` into the job snapshot's
  `stage.agent.model`, and the worker passes it as `ACPAgent(acp_model=...)`
  (`worker/src/agentiz_worker/main.py`): the ACP server applies it to the session after it starts
  (`set_config_option`/`set_session_model`), not via a CLI flag or env var — `claude-agent-acp`
  otherwise falls back to `ANTHROPIC_MODEL`/its own default.
- A stage's `verdict` (`spec.stages[].verdict`, design: `.ai-notes/machine-verdict-plan.md`) asks
  its agent for a machine-readable `AGENTIZ_VERDICT: pass` / `AGENTIZ_VERDICT: fail — reason`
  marker, read into `AgentRun.verdict`/`verdictReason` (nullable `'pass'|'fail'`). Exactly three
  states, no fourth: unset stage ⇒ nothing added to the prompt, nothing parsed, `verdict` stays
  `null`; a valid marker found ⇒ `verdict` set; asked but never got a valid marker (both the main
  answer and the worker's one fallback retry failed to produce one) ⇒ `verdict` stays `null` too —
  same value as "never asked", deliberately indistinguishable to every consumer (only
  `stage.verdict_retry` in the run log tells the two apart). The marker format and regex are
  duplicated on purpose in `layers/app-agentiz/lib/runVerdict.ts` (TS) and
  `worker/src/agentiz_worker/verdict.py` (Python, no shared package) — a format change touches both
  in one commit. Parsing reads only the stage(s) actually marked `verdict: true`
  (`AgentWorkerApiService.resolveRunVerdict`, matched via `AgentStageExecution.stageIndex`), never
  the run's combined `resultSummary` — another stage's prose must not produce a false verdict. The
  fallback retry lives in `run_openhands` (`worker/src/agentiz_worker/main.py`): one extra
  `conversation.send_message`+`run()` on the same session before `close()`, never a loop. A pipeline
  that asks for a verdict routes `agentiz.pipeline`'s workflow port on `pass`/`fail` instead of
  `succeeded` (`completePipelineWait` in `lib/workflow/engineBridge.ts`); `failed` stays reserved
  strictly for an infrastructure failure (the agent never produced a result), never for the agent's
  own "fail" opinion — enabling the flag on a pipeline already wired into a graph silently orphans
  its `succeeded` edge, which is why `nodeDocs.ts` says so on the node itself.
- **Extending a pipeline spec/snapshot/prompt must prove old pipelines keep working, not just that
  the new field works.** A spec written before the field existed has to come out the other end
  byte-identical: same validation result, same prompt text, same job snapshot shape where the field
  is absent, same workflow port. "It doesn't error" is not that proof — a legacy spec silently
  getting a longer prompt, a new default value, or a different snapshot shape is exactly the kind of
  break a schema-level test won't catch. `stage.verdict` is the worked example:
  `services/pipelineVerdictBackwardCompat.test.ts` walks one legacy-shaped spec (the field absent
  everywhere, not merely `false`) through validation, `buildSnapshot`, marker parsing and
  `completePipelineWait` in one file, so the question "does this break yesterday's pipelines" has
  one obvious answer instead of being inferred from four unrelated tests. Any divergence such a test
  finds is a bug to raise and fix or explicitly document — never something to quietly absorb because
  "it's probably fine". Write the equivalent test for the next field before merging it, not after
  something reports a pipeline behaving differently.
- A workflow's **round with a human** — «агент сделал → агент проверил → человек принял», long
  form: [`docs/guides/workflow-human-gate.md`](docs/guides/workflow-human-gate.md) — is expressed
  as an **acyclic** graph with **two inputs**: «задача создана» and «в задаче написали комментарий»
  (`agentiz.task.commented`, emitted from `@AfterCreate` on `AgentTaskComment`, on the model like
  `AgentTask`'s own). The loop closes not by an edge but by a fact: the last node writes the
  remarks into the thread and that raises the second input. The engine's one concession is
  **fan-in allowed, fan-out forbidden** (`validation.ts`) — and those go together, because
  `advance()` keeps its queue of unrun siblings in a local variable and drops it the moment a
  branch parks in an `external` node, so a second edge out of one port would silently never run.
  Four safeguards keep the loop from feeding itself, and two of them are **hard rules, not
  settings**: a comment carrying `runId` never wakes the trigger (that is how every run reports its
  own outcome) and neither does one marked `meta.silent` (the status node's own note); the other
  two are config — `skipIfFlowActive` (checked against `AgentTask.currentWorkflowRunId`, which the
  **run store** maintains, not a node) and `maxRounds` (counted as `AgentWorkflowRun` rows by
  `taskId` + `specId`, so the number is visible to a person and survives a deploy — but only rows
  that got past the trigger and `agentiz.task.match`, `countWorkRounds`: a run the filter stopped
  did no work and is not a round). Defaults are
  strict **only** for the comment input, because no saved graph can already depend on an event that
  did not exist; `created`/`updated` keep `maxRounds: 0` and `skipIfFlowActive: false`, which is
  byte-identical to their pre-existing behaviour, and `humanInTheLoop.test.ts` walks a
  legacy-shaped spec to prove it. `agentiz.task.comment` releases the task **before** writing the
  comment, or safeguard 3 would swallow the very round that comment exists to start; and the
  round only closes by itself if the trigger's `authorKind` lists `agent`, since the remark is
  written by the flow.
- A decision that waits for a **person outside any run** is `AgentApprovalRequest`, never
  `AgentRunInteraction`: the latter is tied to a live worker lease and dies with it, while a
  request holds nothing, survives the run, a restart and a deploy, and closes only on a decision or
  on the flow being cancelled (swept in `lib/workflow/runStore.ts` — the engine has no
  `ExternalNodeExecutor.cancel`). It is addressed by **token** (`assigneeToken`, default
  `agentiz-approval-decide`), never by role or group, so a role invented tomorrow that carries the
  token starts receiving them with no graph edited; `assigneeUserId` narrows to one person and
  widens nothing. `ApprovalService` is the only place that decides, and it holds three invariants:
  one pending request per (workflow run × node), the row is marked decided **before** the graph is
  told (`completeExternal` replays the rest of the graph synchronously, including the node that
  starts the next round), and **a rejection without a text is refused** — that text is what the
  agent receives as its next instruction. A rejection is a *result* on its own port, never a failed
  flow. All three surfaces — panel route, mobile `/approvals`, MCP `decideApproval` — ask the same
  `can(actor, projectId, approval.assigneeToken)`; the mobile inbox filters **per row**
  (`decidableApprovals`), because a blocking row shown to somebody who cannot act on it never goes
  away for them.
- An agent **asks people and moves on** through `POST /requests` of the Agent API (long form:
  [`docs/guides/human-requests.md`](docs/guides/human-requests.md)): the request is an
  `AgentApprovalRequest` with `category`/`askedBy`/`question`/`options`/`answerKinds` on a carrier
  task tagged `human:request`, never an `AgentRunInteraction` (that one parks a live lease). All
  structured columns are nullable and an approval without them renders and decides exactly as
  before; `ApprovalService.decide` takes `option` + `attachmentIds` beside `decision`/`comment` and
  writes the answer into the task thread **directly and `silent`** (a human comment through
  `AgentTaskService.addComment` would start a pipeline run). Voice is an audio attachment
  transcribed through the `speechToText` collection — the core owns no provider and no key. The
  inbox chips are `InboxItem.group`, counted from the same rows (`inboxGroups`), never separately.
  The other half: `AgentTask.createdBy` (`agent`/`flow`, NULL = person/tracker/legacy) makes the
  routine events of a machine-made task (`MACHINE_ROUTINE_TYPES` in
  `lib/notifications/machineTasks.ts`) feed-only with `data.quiet`, summed up hourly as
  `digest.machine_tasks` whose cursor is the journal itself; `approval.requested` is never in that
  set, and `machineTasks: "notify"` in a policy scope turns it back.
- **What a finished run produced is a property of the run, not of the graph that asked for it.**
  `msg.payload` after `agentiz.pipeline` carries the outcome (status/summary/verdict) *and* the
  facts — branch, commit, PR, base, diff counts, task title, project slug — collected by
  `collectRunFacts` (`lib/workflow/runPayload.ts`) and spread in `completePipelineWait`; that is
  what `{{payload.branch}}` / `{{payload.branchSlug}}` in an approval's links read. Absent facts
  mean the payload keeps exactly its eight pre-existing keys, so a graph saved earlier renders the
  same text (`lib/workflow/runFacts.test.ts`). All of that is laid **over** the payload the flow
  carried into the node (`AgentizWorkflowRunStore.parkedPayload`, read in `AgentRun`'s hook),
  never instead of it: the engine hands an external node's outcome on in place of its input, and
  until 2026-12-07 a batch's `sourceTaskIds` vanished there, so `agentiz.tasks.finish` threw on
  every path and the batch stayed «в пачке» forever. A pipeline key always wins a name clash.
  The branch itself lives in **one** column,
  `AgentRun.branch`, written by whichever final action produced it — the repository one computes it
  from the spec and the task (`applyRepositoryFinalAction`), the workspace one copies the proposal's
  `targetBranch`/`baseBranch` in the same update that flips the run to a terminal status, because
  that write is what wakes the workflow hook. Re-deriving it from the pipeline snapshot anywhere
  else is how the three consumers (approval, result card, release query) start disagreeing.
  `pushed` is a fact about **that instant**, never a promise: for a `worker_workspace` run delivery
  is a separate job that starts after the run is already `succeeded`, so a template may name the
  branch and build a preview host from it (`branchToHostLabel` — refuses rather than truncates, or
  two branches would map onto one host) and must not claim the branch is in the remote yet.
- A project whose backlog people keep **in a tracker** is walked one task at a time by
  `agentiz.task.next` (long form: [`docs/guides/tracker-backlog-queue.md`](docs/guides/tracker-backlog-queue.md)).
  "Closed" there is the **tracker's** word: with `externalStatus` set it alone decides (`taskClosed`),
  because a run that pushed leaves the task `done` locally while its issue is open under review —
  exactly when the next task must wait. The node recognises the tasks it took by their
  `workflowStatus` text (default «в работе»), syncs the project itself every tick and answers `busy`
  on a sync error rather than deciding on stale data. A worker directory cannot open a PR, so
  `finalAction.openPullRequest` makes the **server** open one from `AgentWorkerApiService`'s push
  result — never earlier, the branch is not in the remote before that — with `Closes #N` only for an
  issue of that same repository, and never fails the push it follows. The reverse direction — the
  agent writes tasks, people close them — is `agentiz.tasks.open`: it keeps a stock of open tasks
  with a label (`room`/`full`/`busy`), and the agent itself opens the issues with `gh`; both labels
  belong in the queue's `skipTags`, or the development queue takes them.
- `AgentTask.workflowStatus` is free text written by a **workflow** in the customer's language
  («ждём тестировщика»), deliberately beside `AgentTask.status` and never instead of it: that ENUM
  belongs to the pipeline and moves on every run. It must stay out of `WORKFLOW_WATCHED_FIELDS`, or
  a flow writing its own status wakes its own `task.updated` trigger.
- Every "a person may care" event (a question asked, a review waiting, a run finished, a failed
  push — catalogue in `layers/app-agentiz/lib/notifications/activityTypes.ts`, the single source
  the policy schema, the built-in defaults and the UI hints all derive from) goes through **one
  dispatcher**, `ActivityService.record()`: it always INSERTs an `AgentActivity` feed row first —
  the journal is complete whatever the notification policy says — then resolves the policy once
  and fans out through the `activityNotifiers` collection
  (`layers/app-agentiz/lib/activityNotifiers.ts`). A notifier only declares its *channel*
  (`push`/`dashboard`); the policy check lives in the dispatcher, so a new delivery layer cannot
  forget it. app-agentiz owns the events and contributes no *push* listener, because reaching a
  phone means device tokens and credentials. Today there are two listeners: `MobilePushService` in
  the mobile-api layer, and `DashboardActivityNotifier` in app-agentiz itself — the second is not
  an exception to that rule, its recipient is a user of the panel app-agentiz already runs inside,
  so no credential enters the core. Fan-out is fire-and-forget on purpose: some emitters run
  inside the worker's `requestHumanInput` call and must never delay or fail it — which is also why
  nothing there retries, only classifies; `record()` itself never throws either. Push credentials
  are optional everywhere — with none configured nothing is sent and `/devices` still stores
  tokens. Two emit rules with sharp edges: `run.succeeded/failed/cancelled` comes from an
  `@AfterUpdate` hook on `AgentRun`, so a terminal status must be written through an **instance**
  `run.update()` — a bulk `AgentRun.update({status},{where})` bypasses the hook and the activity
  is never born; proposal events are explicit calls at their four sites instead, because
  auto-approve passes `waiting_review` only in transit and a hook would announce a review that no
  longer exists. `interaction.created` keeps its legacy push payload (`type=interaction`) for
  older app builds; every other type travels as `type=activity`. A **workflow** reaches a person
  the same way and no other: the `agentiz.notify` node records a `workflow.notify` activity (push
  `on` by default — the trigger in front of it already did the filtering, unlike the routine
  `repository.*` facts, whose push is `off`), so a graph never talks to a push provider and its
  pushes stay mutable per project in the policy. Deciding *when* belongs to the nodes before it.
  `silent` is **not** a quiet way to deliver something frequent: it only takes the sound away, and
  the card still lands in iOS Notification Center and in the Android shade — which is how one
  image build (a push, a CI run, one `repository.package` per tag) used to leave six cards beside
  the one `workflow.notify` somebody actually asked for. A type that is routine gets `off`.
  An event about the **deployment itself** rather than a project — today only `server.updated`,
  «вышла новая версия сервера» (`lib/serverVersion.ts`) — is marked `scope: 'installation'` in the
  catalogue and goes through the second door of the same dispatcher,
  `ActivityService.recordInstallation()`: its feed row has `projectId: null`, its policy resolves
  through `defaults` alone, and its addressees are the `UserAP.isAdministrator` users
  (`lib/access/administrators.ts`), never a project's members. Each door refuses the other's types,
  because a project event missing its project would otherwise land with the admins. Every reader
  that filters the feed by the caller's projects leaves those rows out by itself; the mobile feed
  adds them back for an administrator, since the push opens it, and sends `projectId: ''` there —
  shipped builds declare the field non-null. The version check identifies a build by `GIT_SHA`
  alone (no sha, or the Dockerfile's `unknown`, means a local run and nothing is said), takes the
  previous one from the latest `server.updated` row — the journal is the cursor — and runs 60s
  after mount: the phone's notifier registers when its own layer mounts, later than this one, and
  a dispatch reaches only the notifiers present at that moment.
- Everything that waits on a **person** — a question, a review, a failed push or reset, a diff held
  by `requireApproval`, an opened PR, a task whose last run died — is one shape, `InboxItem`, and
  **one** place that builds it: `layers/app-agentiz/lib/inbox/` (`items.ts` turns an entity into
  the row a person reads, `collect.ts` finds the entities). It lived in the mobile layer while the
  phone was its only reader; the panel's «Входящие» is the second, and two readers computing "что
  меня ждёт" from two pieces of code is how a screen and a badge start disagreeing about the same
  four rows. Two things stay with the caller and must not move in: the **scope** is an argument
  (`InboxScope.actor` — the phone passes a bare id, the panel the loaded user, so the administrator
  flag and the bypass token apply where they should; compare an addressee with `accessActorId`,
  never `Number(actor)`, which answers `NaN` for the object form and hides the row from the only
  person who could act on it), and the **dismissal** («скрыл напоминание») is `MobileInboxDismissal`
  — a mobile model and a swipe gesture, so the panel simply does not hide reminders. Because the
  app is not redeployed with the server, `services/mobileInboxContract.test.ts` freezes the whole
  answer of the three endpoints below against file snapshots: re-recording them to make a diff go
  away is a change to a shipped client's contract. The panel's own two additions (`href` via
  `href()`, `projectSlug`) live in `lib/panel/inboxPanel.ts` and never enter `InboxItem`. Served as
  `items` by
  `GET /activities/summary`, as `actionRequired` in `GET /tasks/:id` and, per run, in
  `GET /tasks/:taskId/runs/:runId` — the last is what the run screen prints **above** its own
  result, and there `open_run` is stripped because the reader is already there. It is computed from
  the **live entities** on every request, never from the `AgentActivity` journal: the journal only
  grows, so an answered question would never leave it. The rules: the words a person reads are the
  server's (`badge` from `activityTypes.ts`, `label`/`explain` from the builder — a client
  inventing its own leaves three surfaces naming one event three ways, and `explain` is what turns
  a state into a choice: «ревью · 0 файлов · [Отклонить]» names a state machine, not a decision);
  `facts` are files / branch / revision / the first line of an error, never the agent's prose; and
  `actions` name endpoints that already exist (`/interactions/:id/answer`,
  `/proposals/:id/approve|reject`, `/tasks/:id/run`, `/tasks/:taskId/runs/:runId/apply`).
  Two classes of row, and confusing them is what breaks the list: a **blocking** one holds
  something (a parked agent, a reserved worker directory, a diff waiting to be applied), must be
  resolvable from the phone, is what `actionableCount`/`badgeCount` count, and is closed only by
  its own entity — never by time. A **reminder** (`pr`, `run_failed`) holds nothing and is resolved
  by nobody, so it is shown, deliberately **not** counted, and sinks rather than expires: inside a
  group blocking rows sort oldest-first and reminders newest-first, so an old reminder leaves the
  top because newer ones arrive. There is on purpose no expiry rule and no "close the task" action
  — a task that is merely stale is not done, and in a synced tracker saying otherwise is a lie
  other people read. What a reminder does have is `dismiss` («прочитал, разбираться не буду»):
  `MobileInboxDismissal`, keyed by `userId` + the **row's** id (`run:<runId>`), so it records one
  person's reading decision and touches neither the task, the tracker nor the feed — and so it can
  never hide a *future* problem, because the next failure is a new run and a new row id. A blocking
  row refuses it with 409: hiding it would leave the directory reserved with the explanation gone.
  `dismissedCount` + `?includeDismissed=true` + `restore` are what make the gesture safe enough to
  hang on a swipe. Every row also carries `notify` — the delivery decision for its type, resolved
  by the same `explainActivityPolicy` the dispatcher used (hence `pipelineSpecId` in the builder's
  context) plus the scope that decided it — which is what lets the phone edit that one rule from
  the row; delivery is per type per scope, never per row, so the two gestures answer two different
  questions («убрать эту строку» vs «не присылать такое»). Degenerate states get their own kind
  instead of a review with buttons missing:
  `no_changes` (the run touched no file, so approve is closed for good and only the worker's
  directory is still reserved) and `run_failed` (one row per task, keyed off
  `AgentTask.status = 'failed'`, which a re-run clears by itself). The old
  `interactions`/`proposals`/`heldRuns` arrays stay for builds that predate `items`.
- The mobile client speaks three languages and **which one is not the device's decision** — it is
  `UserAP.locale`, the same profile column the panel reads (long form:
  [`docs/guides/mobile-i18n.md`](docs/guides/mobile-i18n.md)). Resolution is profile → the choice
  made on this device → the device's own language → English, and an **empty** `locale` means "nobody
  said" rather than a language — treating it as English would leave a reader on an English screen
  with no switch in sight, the same shape of bug as the timezone one. Empty is *not* the universal
  state, which is the easy thing to assume and get wrong: the panel's ordinary user form writes the
  field only with `config.translation` set (it is not), but adminizer's **first-administrator** form
  asks for a language and stores it — prod's `xziy` carries `en` from the day the panel was set up,
  so that account opens the app in English until somebody uses the language card.
  The app writes it back through `PUT /auth/locale`, the one profile field it may change, and the
  server refuses a tag it has no table for instead of storing a setting no surface can honour. The
  strings themselves are a Kotlin **interface** with three implementations
  (`composeApp/.../i18n/`), not `strings.xml` and not Compose Resources: a third of the text is
  assembled outside composition (an age, a duration, a byte count, the plural of «окно») by
  functions both screens and tests call directly, and `stringResource` is `@Composable`. The
  compiler therefore guarantees completeness; what it cannot see —an entry left in Russian, an entry
  left empty, an interpolated value dropped into a differently-ordered sentence — is what
  `TranslationTablesTest` walks the interface reflectively for. Counts are **methods**
  (`taskRunCount(n)`), never a number the call site concatenates, because Russian needs three forms
  where English needs two. What the **server** writes is deliberately untranslated and stays in its
  own language: an inbox row's badge and facts, an activity type's label, a run's summary — those
  words are one source of truth for the panel, the phone and the push text at once, and a fourth
  copy in the client is a fourth spelling that drifts.
- **How long a mobile session lasts is current server policy, not a number frozen into the token.**
  `verifyMobileToken` (`layers/app-agentiz-mobile-api/lib/mobileAuth.ts`) checks the signature with
  `ignoreExpiration` and then decides expiry itself, from `iat` + `mobileTokenTtlSeconds()`
  (`AGENTIZ_MOBILE_TOKEN_TTL_SEC`, default a year). Both directions of that are the point: raising
  the TTL keeps signed in the phones that are already signed in — the app cannot re-authenticate on
  its own, so an expiry is always a person retyping an admin password — and lowering it actually
  ends the sessions already out there. A check against the minted `exp` can do neither. The `exp`
  claim is still issued, because it is what a client reads; a token with no `iat` at all is treated
  as expired, never as eternal. On top of that, every authenticated answer can carry a renewal: past
  half the lifetime `requireAuth` mints a fresh token into `X-Agentiz-Token` /
  `X-Agentiz-Token-Expires` (named in the CORS `exposedHeaders`, or the browser build would be the
  one client that never sees them) and into the body of `GET /auth/me`, which the app calls on every
  launch — so a phone opened at all never reaches an expiry, and `POST /auth/refresh` is there for a
  client that wants to ask outright. A renewal is **not** a revocation: the previous token stays
  valid to its own expiry, because two requests in flight must not be able to invalidate each
  other's credential. Which is why 401 has to mean something on the client — the app drops the
  stored session and shows the login screen (`App.kt`); before that it retried silently and every
  screen rendered the same error forever.

- *How* a push travels is chosen once, from `PUSH_PROVIDER`, and never branched on again:
  `MobilePushService` builds one FCM-HTTP-v1-shaped `PushMessage` and sends it through a
  `PushProvider` (`layers/app-agentiz-mobile-api/lib/push/`). `firebase` (default) signs and posts to
  FCM here; `gateway` forwards the identical body to `POST {PUSH_GATEWAY_URL}/v1/messages:send` and
  the backend then holds **no** Firebase credentials. Both platforms travel this one route: iOS
  carries the Firebase SDK and registers an FCM token, so the `apns` block of the message is applied
  by FCM rather than by us. Talking to Apple directly (`ApnsPushProvider`, `AGENTIZ_APNS_*`) was
  removed — with it went tracking which APNs host a token belongs to, which Google now decides per
  token; that is why a TestFlight build and a build run from Xcode both work with no setting to
  match them. `MobileDevice` therefore records no transport at all — one route means the column
  could not differ — and `POST /devices` accepts an older build's `transport` field and ignores it.
  Every provider answers the same `PushResult`, and only `reason: 'invalid-token'` deletes a device
  row.
- Push providers read their configuration through `pushSetting()`
  (`layers/app-agentiz-mobile-api/lib/push/settings.ts`), never `process.env` directly. The values are
  **app-manager settings** — slots declared in the layer's `settings` collection, stored in the
  platform's `settings` table — not a table of this layer's own, so a credential can be installed over
  MCP (`agentiz.managePushSettings`) on a deployment whose `.env` is behind a deploy. Two consequences
  of using that mechanism: `process.env` **wins** over a stored value (`SettingStorage.get` checks it
  first), which is why every read reports its `source` and a shadowed write comes back as a warning
  instead of doing nothing visible; and app-manager logs `Setting saved in database: <key>: <value>`
  on save, from `Setting.beforeSaveHook` in the package — which would put a service account or a
  `.p8` in `logs/app.log` and on stdout, so `lib/push/redactSettingLog.ts` wraps the winston format
  and masks the value of every key `isSecretPushSetting()` names. It wraps both `AppManager.logger`
  as imported *and* the running instance's own class logger: under tsx those are not always the same
  object, and wrapping only the wrong one fails silently. A write validates, then calls
  `resetPushProviders()` — the cached provider pair is what makes a change take effect without a
  restart, and it lives on a `Symbol.for` global for the same reason every other registry here does.
  Stored values are write-only through this layer: `describe()` masks and nothing returns a credential.
- *Which* events reach push/bell is one json app-manager setting, `AGENTIZ_NOTIFY_POLICY`
  (`layers/app-agentiz/lib/notifications/policySettings.ts`, slot + schema generated from
  `activityTypes.ts`; writes via `NotificationPolicyService` / MCP
  `agentiz.manageNotificationPolicy`, mobile `GET/PUT /notification-policy` merges only the
  caller's own entries). Same mechanics as `pushSetting()`: env wins — and shadows the stored
  document **entirely** — every read reports `source`, a shadowed write returns a warning. Not in
  `PipelineSpec.spec` on purpose: a spec snapshots into the run and ships to the worker, and "будить
  ли человека" is the recipient's preference, which must not freeze at queue time. Three scopes,
  resolved per channel from specific to general — `pipelines[specId]` (via `AgentRun.pipelineSpecId`,
  set in `createRun`; `task.pipelineSpecId` is the *latest* run's spec and cannot stand in) →
  `projects[projectId]` → `defaults` → built-in; inside a scope an explicit type entry beats the
  scope's `mute: true`, so "проект замьючен, кроме явно включённого пайплайна" needs no special
  code. `set()` prunes entries whose project/pipeline id no longer exists. The policy filters
  **delivery only**: the `AgentActivity` feed row is written regardless, which is what makes
  "почему не пришло" debuggable (`GET /activities`, per-user seen mark in `AgentActivitySeen`).
- Agentiz sends into Adminizer's own notification subsystem (the bell) through one seam,
  `layers/app-agentiz/lib/notifications/dashboardNotifications.ts`, under its own class `agentiz`
  (permission token `notification-agentiz`, registered by adminizer's base service). Two things about
  that subsystem decide how anything is written into it: `title`/`message` are `STRING(255)`, and the
  shipped bell renders **only** those two — `metadata` is JSON and unlimited but invisible, so it is
  storage for ids and links, never for what a person has to read. Always pass `userId`: an
  unaddressed notification goes to every user holding the permission. The whole thing is off unless
  `notifications.enabled` is set in `config/adminizer.ts` (env `ADMINIZER_NOTIFICATIONS`), and the
  seam is a silent no-op when it is — callers never check.
- A run's log is written from two places and read from one. The worker posts milestones
  (`workspace.*`, `stage.started/completed`, `hook.*`) inline, but everything the agent produces
  *while* a stage runs (`stage.tool`, `level: debug`) goes through `LiveEventStream`
  (`worker/src/agentiz_worker/live_events.py`): `ACPAgent` invokes its event callback synchronously
  on the ACP portal thread, so a blocking POST from there stalls the agent's turn. Both threads take
  their `sequence` from one lock-guarded `SequenceCounter`, and every terminal POST is preceded by
  `flush()` — a log line arriving after the run's result reads as garbage. On the read side
  **everything** goes through `listRunLogs` (`layers/app-agentiz/lib/runLogs.ts`): the dashboard,
  the mobile API, the task screen and `agentiz.runDetails`. Its first page is the **tail**, keyed by
  `(createdAt, id)` — a run streaming its tool calls outgrows any fixed limit, and a reader taking
  "the first N" stops showing new lines exactly on the run somebody is watching.
- Harness limits and queue scheduling (design: `.ai-notes/harness-limits-and-scheduling.md`): a
  usage limit belongs to an **account**, so the core models it as `AgentHarnessSubscription`
  (+ `AgentWorkerHarness` binding per worker × harness, + `AgentHarnessUsageSample` history).
  `subscription.exhaustedUntil` is the **only** field that closes the claim gate; `windows` is
  advisory telemetry that reaches enforcement solely through `stopPolicy` thresholds or a
  classified refusal — both applied in `AgentCapacityService`, the single write point (samples,
  cache invalidation, waking deferred jobs on recovery). Provider specifics (refusal wordings,
  usage-report shapes) never enter the core: they come through the `harnessLimitProviders`
  collection — `layers/app-agentiz-claude-limits` is the first provider — and with an empty
  collection everything still works manually (`agentiz.manageWorker markHarnessExhausted` /
  `clearHarnessLimit`). **How a window's number is read is also the provider's, and travels on the
  window, never on the harness key**: `usedPercent` is always the *spent* share (that is what
  `stopPolicy` and every sample compare), while `meter: 'remaining'` — Codex, whose own console
  counts down — makes the panel and the phone print `100 − usedPercent` as «осталось N%», and
  `sessionWindowMinutes` (Claude: 300) is what licenses «ещё N полных 5-часовых окон» beside a long
  window's remaining time. Both are absent by default, which is byte-identical to the reading every
  stored window had before they existed; absent `sessionWindowMinutes` means the unit is unknown,
  not five hours, so a Codex bucket shows only its reset moment plus hours and minutes. Both claim sites now delegate to `AgentJobClaimService.claim()` — a new
  queue filter goes **there** (still as a SQL column, never JSON), not into two hand-kept WHEREs;
  the same service enforces `AgentWorker.maxConcurrentJobs` under a `FOR UPDATE` of the worker
  row. A failed pipeline result whose error text a provider classifies as a limit is **deferred,
  not failed**: job → `released` + `deferReason` with the claim's `attempt` increment refunded
  (deferrals have their own budget, `AGENTIZ_JOB_MAX_DEFERRALS`), run keeps its status and only
  carries `waitingReason`/`waitingUntil` (deliberately not a new status ENUM value), and a pinned
  job's `availableAt` is the actual reset time while an unpinned one retries in minutes on another
  worker. `AgentRunJob.harnessKey` is derived only in `lib/harness.ts` ('mixed' in the column ⇒
  exact list in `snapshot.harnessKeys`); git-only jobs stay NULL and are never limit-gated.
  Working hours live in `spec.constraints.activeHours` (start-only enforcement; `pause` needs a
  worker release and is rejected by validation) and in `AgentWorker.activeHours` — the first is a
  job property and lands in `availableAt`, the second is a claim-side gate and must never touch
  `availableAt`.
- **A usage limit belongs to an account; an authorization belongs to a machine** (long form:
  [`docs/guides/harness-authorization.md`](docs/guides/harness-authorization.md)). A dead credential
  is therefore *not* an `exhaustedUntil` on the subscription but `AgentWorkerHarness.authState`
  (+ `authDetail`/`authCheckedAt`/`authFailedSince`) on the worker × harness binding — one worker
  logged out says nothing about its sibling on the same Claude account — and it has no end moment,
  so `run.waitingUntil` stays **null** and nothing ever puts a resume time on it. Written only by
  `AgentCapacityService.applyAuthState()`, from two sources: the worker's usage reporter, which is
  the only thing that can tell *before* a run (a report with windows proves the credential works,
  and that is also what heals a machine whose worker is too old to send the field; a report with
  `auth` and **no** windows is legal and writes no sample), and a stage failure the provider
  classifies as `kind: 'auth'` — checked **before** every quota pattern, because "упёрся в лимит"
  and "разлогинен" stop the work identically and end completely differently. The worker only ever
  claims `expired` where nothing local can recover (4xx from the token endpoint, no or expired
  refresh token); no network and `AGENTIZ_CLAUDE_TOKEN_REFRESH=0` are `unknown` and stay silent, or
  a minute offline would stop the fleet. `null` is "nobody said" and behaves byte-identically to
  before the column existed — the first test in `services/harnessAuth.test.ts` is that proof.
  The half that is easy to leave out is the **voice**: a gated harness key simply does not match
  the claim query, which is exactly how a task launched from the phone used to sit queued with
  nothing anywhere saying why, so `sweepAuthBlockedRuns()` turns that silence into
  `run.waitingReason = 'harness_auth'`, a run-log line and one `harness.auth_required` activity
  (hence a push, hence the mobile `harness_auth` inbox row) — once per run, deduplicated on
  `waitingReason`, both doors going through `noteAuthBlockedRun`. An unpinned job is only called
  blocked when **no** worker can log in to that harness at all. That inbox row is the one blocking
  row with no button (the fix is a browser on the worker machine) and it is closed by its own
  entity alone: the first healthy report clears the binding and the row disappears with nobody
  pressing anything.
- Daily reset alignment (`AgentHarnessSubscription.alignReset*`, logic in `lib/harnessAlign.ts`,
  long form: [`docs/guides/harness-reset-alignment.md`](docs/guides/harness-reset-alignment.md)) is
  **best-effort discipline over when a session window opens**, never enforcement: it reads the same
  advisory `windows` telemetry the UI shows, does nothing when telemetry is stale or absent, and
  never touches `exhaustedUntil`. Two arms, both derived from the next anchor `A`, window length
  `W` and tolerance `T` (±1h, `ALIGN_TOLERANCE_MS`): a claim-side `hold` in `(A−2W+T, A−W−T)`
  (added to `gatedHarnessKeys()`, like `activeHours` it must never touch `availableAt` — the first
  claim after the hold opens a window whose reset lands within `A±T` by itself), and a `poke` in
  `[A−W, A)` that rides the **response** of `POST /harness-usage` as `openWindow` — decided on
  telemetry that very report refreshed, executed by the worker as a one-word `claude -p`
  (throttled, re-reports immediately so the server stops asking). The tolerance is the accepted
  trade: under continuous load the reset lands within ±1h of the anchor and the daily pause costs
  up to ~`W−2T` (≈3h — 24h does not divide evenly by 5h, so some gap is mathematically
  unavoidable); an idle night still ends in a poke at exactly `A−W` and a reset at the anchor to
  the minute. The poke is the one thing here that runs an **external binary** — everything else in
  that module reads the credential itself or goes through `npx` — so it is the only part with a
  requirement on the service's environment, closed from both sides: `claude_cli_path()` resolves
  the CLI (`AGENTIZ_CLAUDE_BIN` → `PATH` → the usual install locations) and `install-service` writes
  `Environment=PATH=` (`service_path_value()`, `~/.local/bin` first, before `EnvironmentFile=` so a
  profile can still override). Both exist because systemd hands a service its own minimal `PATH`
  without `~/.local/bin`, which is exactly where the CLI installs itself: a bare `claude` then fails
  with `[Errno 2]` every throttle interval while the stages keep working (`node`/`npx` live in
  `/usr/bin`) — that is how it went unnoticed on prod from 2026-08-19 until 2026-09-05, 175 attempts
  and not one window opened by the mechanism. A unit written before that fix has no `PATH` line and
  an upgrade does not rewrite it: such a machine needs `install-service` run again. What the poke
  did is answered on the **next** telemetry report (`poke: {ok, at, error?}` beside `raw`, never
  inside it) and stored as `AgentHarnessSubscription.lastPoke` with `failedSince` (the streak's
  start, so a reader sees «не работает с 04:01» rather than the latest of twenty-nine); it is shown
  by `subscriptionView` and the panel's harness card. `lastPoke: null` therefore means either
  "never asked" or "worker older than the field" — the journal separates those, and nothing else
  reports a poke, because it happens outside any run. A second field, `keepWindowsOpen`
  («Открывать окна подряд»), opens windows back to back — no window open ⇒ `poke` — and with
  alignment on holds only the exact `(A−2W, A−W)`, no tolerance, since the moment is then chosen
  by the mechanism rather than by a random claim; it is a fourth argument to `alignState`, so a
  subscription without it answers byte-identically to before the column, and the worker does not
  participate in the decision at all (no `worker` tag release). Its one guard outside that
  function: an **exhausted** subscription is never asked to poke, or a weekly limit would have the
  worker running `claude` every throttle interval for days. And the
  session window belongs to the **account**, not the machine: a person working in Claude Code under
  the same `accountUuid` opens the very window the alignment meant to open, so on such a deployment
  it can only win on a day nobody touched the account before the anchor.
- Usage telemetry is **pushed, never pulled**: the numbers live behind a credential on the worker
  machine (Claude's OAuth token), so `claudeLimitProvider` declares no `refresh()` and the server's
  refresh cycle is a no-op with only that provider registered. The worker reports every 120s from
  `worker/src/agentiz_worker/harness_usage.py` (`POST /harness-usage`, deliberately outside any job
  lease — a spent subscription is exactly the state in which the worker holds no job), sending its
  collector's payload **verbatim**: window names and field spellings are provider vocabulary and are
  decoded only by `interpretReport` in the provider layer. Both external transports — that endpoint
  and `agentiz.reportHarnessUsage` — enter through `AgentCapacityService.applyReport()`, so a report
  shape is understood in one place; `applySnapshot` stays the single write point behind it. A
  collector returning nothing sends nothing on purpose: an empty report would auto-create a binding
  and a subscription for a harness that machine does not run. The Claude collector **renews the
  OAuth token itself** when it has expired, writing back to the store the CLI owns — the CLI only
  refreshes when it is about to call the API, so without this the numbers would freeze exactly
  while the machine is idle. That write is a compare-and-swap plus an atomic replace, and it must
  persist a **rotated** refresh token or the CLI is logged out (`AGENTIZ_CLAUDE_TOKEN_REFRESH=0`
  disables it). A subscription therefore carries **two** clocks and they answer different
  questions: `lastSignalAt` ("воркер ещё присылает") moves with every report, `lastLimitChangeAt`
  ("простой подписки") only when a window's quota really moved. The second one is why a window's
  `resetsAt` is compared **with a minute of tolerance** (`RESET_JITTER_TOLERANCE_MS` in
  `AgentCapacityService`): a provider may recompute the moment per request — Claude's one 07:00
  window arrives as `06:59:59.654Z` and `07:00:00.164Z` two minutes apart, jitter that crosses a
  second *and* a minute boundary, so neither exact comparison nor truncation works, while a real
  reset moves the moment by a whole window. Compared exactly it read as a quota change on every
  heartbeat and the panel said «лимиты изменились только что» forever
  (prod, 2026-09-07 → 2026-09-09). A test that feeds the same `Date` object twice cannot see this
  — the regression test in `harnessCapacity.test.ts` replays the jittering shape prod actually
  sends.
- **Antigravity (`agy`, Gemini) is the third harness and follows the same seams** — worker
  collector + `AUTH_PROBES` in `harness_usage.py`, provider layer `layers/app-agentiz-agy-limits`,
  profile in `lib/harnessCatalog.ts`, key spelled in `lib/harness.ts`; long form is the Antigravity
  paragraph of [`docs/guides/harness-provider-telemetry.md`](docs/guides/harness-provider-telemetry.md).
  Facts that break silently: `agy usage --json` signed **out** answers a sentence with exit 0, so the
  collector checks the *shape*, never the exit code, and stays silent on a machine without the CLI
  (every worker runs every collector); its quota is `remaining_fraction`, stored as *used* with
  `meter: 'remaining'` like Codex's, and the window key is `bucket.id` (`gemini-weekly`) — the name a
  `stopPolicy`/`limits` entry is written against; there is no poker (weekly window, nothing to open).
  A **level is part of the model id** (`gemini-4-hydrogen-low|medium|high|xhigh`): `agy acp` splits a
  full id given to `set_config_option(model)` into family + `thought_level`, so the worker's
  `reasoning_settings` swaps the suffix instead of setting an option the SDK cannot reach, and a
  level with no model only warns. The failure classifier is deliberately narrow (the CLI's own
  wordings): bare «authentication required» is also git's and «Disk quota exceeded» the OS's, and
  neither may close this machine's Gemini gate. A new provider layer is listed in **four** places —
  `INIT_APPS_TO_ENABLE` (root `index.ts`), `tsconfig.json`, `tsconfig.runtime.json`,
  `vitest.config.ts` — and missing the first starts nothing, with no error. A subscription born from
  an `agy` report has `provider: 'google'`. The worker half is a separate deploy: server code on
  `main` does not reach it, and until it is rolled out no `agy` telemetry or level mapping exists.
- The admin assistant's dialogs live in a table, `AgentAssistantConversation`
  (`agentiz_assistant_conversations`, keyed by `agentId` + `userId`), not in the service: a deploy
  used to end every conversation and drop the model's context mid-dialog. Adminizer reads the
  dialog list through a **synchronous** contract (its `AbstractAiConversationHistoryService` —
  `list`/`getActive`/`create`/`select`/`remove`/`saveActive` all return values, not promises), which
  a table cannot answer, so `lib/ai/assistantConversationHistory.ts` is a cache in front of it:
  `AppAgentiz.mount()` awaits `loadConversations()` **before** the model is registered (a read from
  a cold cache would answer "no history" and open a second dialog beside the stored one), reads are
  served from memory and writes go through one serialized queue behind them. The table is the
  source of truth — `getSession` fills a fresh openharness `Session` from the active dialog, so the
  history comes back even on the pinned adminizer build.7, whose panel has no conversation
  endpoints at all and never calls any of that contract. Two rules keep the queue from becoming a
  write amplifier: a dialog with no messages is never inserted (opening the panel must not leave a
  row per visit), and a save whose payload hashes to what was last stored is skipped — adminizer
  re-saves the active dialog on every poll and once more after each turn. Inlined images are stored
  as a placeholder text part instead of their base64: whole messages are never dropped to save
  space, because that can separate a tool call from its result and the provider then rejects the
  restored dialog.
- A repository fact — commits landed in a branch, a CI run finished, a package version was
  published — reaches a workflow through
  **one** function per fact, `publishRepositoryPush` / `publishRepositoryCiRun` /
  `publishRepositoryPackage` in
  `layers/app-agentiz/lib/workflow/repositoryEvents.ts` (long form:
  [`docs/guides/repository-events.md`](docs/guides/repository-events.md)). There are deliberately
  **two sources** of each — a webhook we install ourselves and a 15-minute poll — and the poll is
  *not* switched off where a hook exists: GitHub never retries a delivery it could not make, and
  the server is unreachable for a minute on every deploy. What makes them one source instead of two
  is `AgentRepository.watchCursor`, moved **only** by those two functions: a push a hook already
  reported leaves the branch head equal to the stored one and the next poll says nothing. Anything
  that advances the cursor elsewhere is how the two start double-firing. The first look at a
  repository emits nothing at all (`seedWatchCursor`, one whole write, not a cursor built up branch
  by branch — a pass that died halfway would make every branch missing from it read as new). The
  fact is about a *repository* but the payload carries `projectId`, because every node filters by
  project: one repository linked to two projects raises two events off one observation, and the
  platform is still asked once. `ownRunId`/`ownTaskId` are matched on `AgentRun.branch` and not on
  the sha (a person adding a commit to the agent's branch is inside a round that is already
  running), and the trigger's `ignoreOwnRuns` therefore defaults **on** for a push and **off** for
  a CI run — the second is the whole point, since "упала сборка нашей ветки" is what closes the
  rework round through `agentiz.task.comment`. Because that default depends on `event`, the schema
  carries no `default` and `bind()` resolves it, exactly as `triggerFilters` does for comments.
  `ownTaskId` is also copied into the payload as `taskId` (the name every node downstream reads),
  and is **absent** rather than null when no run of ours made the push — `payloadOf` would take a
  null for a task it failed to load.
  The **package** fact (`agentiz.repository.packagePublished`, GitHub's `package` hook event) is
  the deliberate exception to all of the above and the exception is the point: the poll reads the
  git API and knows nothing about registries, so this fact has **one** source, **no** cursor —
  there is no second observer to keep quiet, and re-delivery is idempotent through the journal's
  unique `(endpointId, dedupeKey)` — and **no** attribution, because an image carries no branch, so
  `branches`/`ignoreOwnRuns` are not read on it at all and a graph guards itself with
  `skipIfFlowActive`/`maxRounds`. A missed delivery is therefore lost rather than late; guaranteed
  delivery would mean a registry reader over the OCI Distribution API with a `{tag: digest}` cursor
  of its own, which does not exist. Two things also have to be true for it to arrive at all: the
  package must be *linked* to the repository (published from its workflow, or labelled
  `org.opencontainers.image.source`) — an unlinked container is an org-level event no repository
  hook sees — and the hook must already ask for the event, which is why the installed event set is
  stored as `webhook.events` and a stale one is **patched** rather than reinstalled: reinstalling
  rotates the secret and a delivery in flight then arrives unverifiable. Adding a fact to
  `HOOK_EVENTS` without that comparison leaves every repository linked earlier on the old set
  forever, silently.
- The webhook is the **repository's**, not the project link's: one hook per `AgentRepository`, and
  its secret lives in `AgentRepository.webhook` because we issued it *to* the platform — which is
  why the `github-repository` mapper declares `auth: 'mapper'` instead of letting the receiving
  layer compare a token against the endpoint's own, and why that column never leaves the server
  except through `maskRepositoryWebhook`. The lifecycle follows the links from the **model hooks**
  on `AgentProjectRepository` (four callers write a link; only a hook covers all four) and is
  deferred to `transaction.afterCommit`: started inline it would hold the transaction open for a
  GitHub round trip, or — on sqlite, one connection — run its queries beside the open transaction
  and break it outright ("cannot commit - no transaction is active"). Reconciliation is serialized
  per repository (`syncRepositoryWebhook`): two concurrent passes each delete what they take for
  the other's stale hook and write their secret over it, leaving a hook whose secret nobody stored.
  No hook is a **supported state**, never an error — no `AGENTIZ_PUBLIC_URL`, no receiving layer,
  a connection whose organisation trimmed its scope: the reason goes to `webhook.lastError` and the
  poll carries that repository. No new OAuth scope is needed; `repo` already covers installing a
  hook and reading its delivery log.
- Inbound webhooks are received by `layers/app-agentiz-webhooks` and understood by nobody there:
  the seam is the core's `webhookMappers` collection plus the `WebhookHost` registry
  (`lib/webhooks/`), and **both sides are optional**. The body is taken **raw** (a signature is
  computed over the bytes that arrived; `JSON.parse` + `JSON.stringify` does not reproduce them),
  and the router's own `express.raw` cannot do that alone: `appManager.init()` puts a global
  `express.json()` ahead of every route, so the raw read is reserved for the webhook path in the
  root `index.ts` **before** `init()` (`reserveRawWebhookBody`, `lib/rawBody.ts`). Without that
  line every signed delivery is 401 with an empty `payloadExcerpt` in the journal — which is how
  prod failed on the first repository ever linked (2026-10-04), while the tests, mounting the
  router on a bare express app, stayed green. The Worker API has the same trap the other way round:
  a pipeline result carries the run's whole diff, and app-manager's global parser (`BODY_LIMIT`,
  1mb) answered 413 before the router's 25mb was read, so `reserveWorkerApiBody`
  (`lib/workerApiBody.ts`) parses that path in `index.ts` before `init()` too. The symptom is not a
  413 anywhere a person looks: the worker cannot report its own failure (the report carries the
  same diff), restarts, re-runs the agent on the same job and the run ends as "lease expired too
  many times", with the work stashed in the directory. The router is mounted on `appManager.app`, never
  through `adminizerMiddlewares` — that
  dispatcher prefixes everything with `/dashboard` and an integrator would be posting into the
  admin panel. `endpointId` in the path is not a secret in a URL: it is what says, before the body
  is parsed, which mapper this is and whose secret to check. `AgentWebhookDelivery` is written for
  **every** delivery including `rejected` and `ignored` — most rows are `ignored` and that is
  healthy — and idempotency rests on the composite **unique** index `(endpointId, dedupeKey)`,
  declared in the migration **and** on the model: present only in the migration it would
  deduplicate in production and silently not at all under `sync({ alter: true })`, where a
  re-delivery publishes a second event. The `github-repository` mapper creates **no task** — a
  deviation from that layer's base model, recorded in `.ai-notes/project-webhook-api.md`, because a
  repository event is not a request to do anything; `agentiz.task.create` in the graph is.
- A workflow reacts to Agentiz through **one** seam: `layers/app-agentiz/lib/workflow/`. Task facts
  reach the engine as app-manager emitter events (`agentiz.task.created` / `agentiz.task.updated`),
  emitted from `@AfterCreate`/`@AfterUpdate` hooks on `AgentTask` rather than from the four places
  that create tasks — and `task.updated` watches `title`/`description`/`tags` only, because a run
  moves `status` constantly and a flow that starts pipelines would otherwise feed itself. Declaring
  the event class (`@Collection events`) is what puts it in the canvas dropdown; emitting is
  separate from declaring. The three node types (`agentiz.task.trigger` / `.match` / `.run`) go out
  through the `workflowNodes` collection with **type-only** imports of `@nodeknit/app-workflow`, so
  the engine being absent or disabled costs app-agentiz nothing. Graphs are stored by this layer
  (`AgentWorkflowSpec`) and so is run state (`AgentWorkflowRun`, `workflowStores`) — the second is
  not optional once a node waits: `agentiz.pipeline` parks a flow in `waiting_external` for the
  whole length of a pipeline, and the engine's in-memory default would lose it on the next deploy.
  Waiting and not waiting are **two node types** (`agentiz.pipeline` vs `agentiz.task.run`), because
  the engine dispatches on a node's `kind` and a kind cannot depend on config. The continuation is
  an `@AfterUpdate` hook on `AgentRun` → `completePipelineWait` (`lib/workflow/engineBridge.ts`,
  ref `run:<id>`), separate from the activity hook next to it so a workflow never waits behind push
  fan-out; a failed pipeline takes the node's `failed` port rather than failing the flow. That
  bridge and the MCP tools (`agentiz.workflows` / `workflowDetails` / `workflowSchema` /
  `manageWorkflow` / `fireWorkflowTrigger` / `cancelWorkflowRun`, all thin wrappers over the same
  `WorkflowAdminApi` the canvas uses) are the only two places that reach *into* the engine at
  runtime; everything else is data through collections. There is deliberately no "run this
  workflow" verb — a flow runs because a trigger fired, and the manual gesture names one trigger
  node. Two things a list-shaped node config must respect: the canvas drops the whole config to a
  JSON textarea if any schema property is an array (hence comma-separated strings), and a trigger
  binder must be idempotent per `listenerKey` — the engine can rebind twice concurrently on
  startup, which would otherwise run the flow twice for one task.
- A number a person may want to turn without editing a graph («публикуй через 10 минут», «пачка от
  10 задач») is a **workflow variable**, read in a node config as `{{vars.<key>}}` (long form:
  [`docs/guides/workflow-variables.md`](docs/guides/workflow-variables.md)). The engine resolves it
  right before a node runs and when a trigger binds (`WorkflowHost.resolveConfig`, Agentiz side in
  `lib/workflow/variables.ts`), so the graph keeps the reference and never the value — resolving it
  in the spec provider instead would let the canvas save a value over the reference. A config with
  no `vars.` is returned untouched, which is the legacy-graph guarantee. Every write must call
  `engine.configChanged()`, because a trigger's config is read only at bind time. An agent writes
  through the Agent API within `agentWritable` + type + `min`/`max`, and an `action` variable is the
  only way it may start a branch by name — which branch is the administrator's choice, never the
  agent's.
- A Telegram chat reaches Agentiz through `layers/app-agentiz-telegram` (long form:
  [`docs/guides/telegram-bot.md`](docs/guides/telegram-bot.md)): **one bot per installation**,
  chats linked to projects by a one-time code, messages gathered into a window counted from the
  first message whose length is the **trigger node's** `windowMinutes` (default 5; one batch per
  chat, so the shortest bound node wins), a closed batch raised as `agentiz.telegram.batch` — the bot
  creates **no task**, the graph does (`agentiz.telegram.task`). The token lives in
  `agentiz_telegram_bots`, not in app-manager `settings`, because app-manager logs every stored
  setting's value; `AGENTIZ_TELEGRAM_BOT_TOKEN` still wins. "Do several small tasks in one run" is
  `agentiz.tasks.batch` → one umbrella task → `agentiz.pipeline` → `agentiz.tasks.finish`
  (`lib/workflow/taskBatchNodes.ts`); the marker is the `workflowStatus` text «в пачке», and a
  graph that does not end in `tasks.finish` on **every** exit leaves the marker behind and blocks
  every later batch of that project. Video in a task is cut on the **server** (`ffmpeg` in the
  image) by the external node `agentiz.task.media`, transcribed through an OpenAI-shaped
  `/audio/transcriptions` endpoint configured by `setTranscription`; a Telegram **reply** to a bot
  message about a task becomes a comment written straight into `AgentTaskComment` (never via
  `AgentTaskService.addComment`, which would start a pipeline run by itself).
- A migration file under `layers/app-agentiz/migrations/umzug/` does nothing until it is also listed
  in `migrations/umzugExports.ts` — that hand-written array, not the directory, is what runs.
- **On sqlite, `changeColumn` and `removeColumn` corrupt any table that carries a composite unique
  index, and they do it while reporting success.** Both rebuild the table, sequelize reconstructs
  the old shape through `describeTable`, and that copies a composite index's `unique` flag onto
  **every** column of the index (`lib/dialects/sqlite/query-interface.js`). One such call in
  `1787000500000_run_interactions` left `agentiz_tasks.projectId` and
  `agentiz_stage_executions.stageIndex` uniquely constrained — a fresh install that holds one task
  per project and one stage per run, whose only symptom is the seed dying on `UNIQUE constraint
  failed: agentiz_tasks.projectId`. `addColumn` is safe (a real `ALTER TABLE ADD COLUMN`); the
  other two need a dialect guard, and widening an ENUM is a **no-op on sqlite anyway** — it is
  plain `TEXT` there with no CHECK. `migrations/migrationSchema.test.ts` replays every migration on
  an empty sqlite and fails on an unexpectedly unique column, a missing composite index, or a
  project that cannot hold two tasks. An already-corrupted file cannot be repaired through
  sequelize (its rebuild reads the inline `UNIQUE` back as an index) — delete it.
- Schema is managed by **one** mechanism per database and the repo already picks it: with no
  `DATABASE_URL`, `index.ts` sets `ORM_ALTER=false` + `USE_MIGRATIONS=true`, i.e. migrations, the
  same as production. `sync({ alter: true })` is the fallback for a `DATABASE_URL` setup and has
  the same sqlite rebuild hazard as above; running both against one file also makes umzug fail on
  objects `sync` already created.
- The panel's knowledge base (adminizer's `documentation` subsystem) is fed by **one collection**,
  `documentation`, handled in app-adminizer (`local_modules/app-adminizer/src/docs/`). Adminizer
  accepts exactly one `AbstractDocumentation` per instance, so what is registered is a
  `CompositeDocumentation` that fans out over what the installed modules contributed — a markdown
  directory (`{ dir }`, wrapped in adminizer's own `FileDocumentation`) or a whole implementation
  (`{ provider }`) for a module that keeps articles in a database. Document ids are namespaced by
  the contributing `appId` (`app-agentiz.tasks`, separator in `src/docs/types.ts`): they travel
  through `/dashboard/docs/:id`, the assistant's skills and in-document links, so two modules
  shipping an `intro.md` must not shadow each other. `search`/`forContext`/`keywords` are
  delegated to each source rather than recomputed by the base class, or a source with real
  full-text search would silently lose it. Who may read an article is declared **in the
  collection**, not in the article: `documents: { <source-local id>: { accessRightsToken } }` on
  the source (plus a source-wide default), and that wins over the document's own frontmatter —
  the token belongs next to the `registerToken` call it refers to, and text that is written and
  translated by people who do not decide permissions must not be able to widen its own audience.
  Frontmatter still counts where the collection is silent; an entry naming an id no document has
  is logged instead of quietly never applying. The subsystem has **two** switches and needs both:
  `documentation.enabled` in `config/adminizer.ts` and a registered implementation — app-adminizer
  registers the composite when the first source appears and unregisters it when the last one goes
  away, so a deployment where no module ships articles has no empty knowledge base in its
  navigation. Per-document access is declarative frontmatter (`accessRightsToken`, `models`), the
  base token is `read-documentation`, and nothing here creates tokens. Agentiz's own articles live
  in `layers/app-agentiz/docs/panel/*.ru.md`, bound to pages and models through `urls:`/`models:`.
  Reading an article from the page it is about needs **no code in a module**: adminizer's own
  header carries `DocsInfoButton` (`components/docs/DocsDrawer.tsx`), which appears as soon as the
  shared `docs` prop is non-empty and opens the text in a sheet next to the page, with `#info` /
  `#info=<id>` as deep links. That prop is filled from the article's `urls:` — so binding an
  article to a page *is* the whole integration, and a module page must not grow a documentation
  button of its own.
  app-adminizer is a **separate package**: prod installs it from the registry (`local_modules` is
  excluded from the Docker context), so a change to the seam needs a publish + lock bump, while a
  change to an article ships with the server image.
- The image installs `@nodeknit/*` from the `commit` dist-tag (`local_modules` is excluded from
  the Docker context), and `container.yml` repoints that tag at the submodule shas this repo pins.
  Nothing about the install layer changes when the tag moves, so BuildKit used to reuse an older
  `node_modules` and the bump never reached prod — with a green build and no error anywhere. The
  tagged versions are therefore passed in as `NODEKNIT_COMMIT_VERSIONS` and are part of that
  layer's cache key; a new local module needs an entry in the workflow's `base` map or it inherits
  the same silent staleness. The Dockerfile installs **exactly** those versions rather than the
  tag: the re-point is `|| true` and three packages answer it 403, so "commit" can sit on whatever
  a submodule's own CI published last — on 2026-11-16 that put adminizer 5.2 under a repo pinned
  to 5.1 and prod answered 502 the first time a pin change rebuilt the install layer. When prod runs code that does not match the submodule, check the
  installed package version (`window.adminizerVersion` on any panel page) before reading anything
  else. The lockfile that install reads is `yarn.lock` in **berry** format (`__metadata: version 9`)
  — the image runs `corepack prepare yarn@4.14.1`, and `packageManager` in `package.json` says the
  same. A stray `yarn` from `PATH` (classic 1.x) rewrites the whole file into the v1 format without
  a word, which looks like an 18k-line diff and hands the build a lockfile its yarn will silently
  re-resolve from scratch. Update it with `corepack yarn install --mode=update-lockfile`, and treat
  a `# yarn lockfile v1` header at the top of the file as damage to revert, never to commit.
- A panel module that lives in a **package** (`vite.config.ts` builds
  `node_modules/@nodeknit/app-workflow/adminizer/modules/*` next to the layers' own) is built from a
  different place than a layer's module, and a stylesheet a dependency ships is where that bites:
  Vite's `?inline` returns an **empty string** for a css file resolved out of `node_modules`, while
  from the symlinked local checkout it inlines correctly — so the local `dist/modules` looks right
  and the image ships the same module with no css and no error anywhere. Import a dependency's css
  as `?raw` (`adminizer/modules/lib/injectStyles.ts` in app-workflow). What it looks like when it is
  missing: React Flow's canvas with a black minimap, a control bar stretched across the top and
  nodes placed by the document flow instead of by the pane transform.
- The panel's own screens live under **one** address tree, `/agentiz`, parsed by
  `layers/app-agentiz/lib/panel/routeTree.ts` — the only place that knows it, imported by the
  server and by the browser module, so an address is only ever spelled by its `href()` (long form:
  [`docs/guides/panel-ui.md`](docs/guides/panel-ui.md)). One registered `adminizerMiddlewares` entry
  serves the whole tree (the dispatcher matches a **prefix**, so `:param` in `route` does nothing
  and `req.params` is empty), and `?_method=` on it is the JSON API of those screens, not an
  address. Everything *around* the content belongs to the panel and reaches it as **page props**
  our render supplies — `menu`/`menuSections` from `lib/panel/menu.ts`, breadcrumbs and the help
  button from `lib/panel/render.ts`; page props override shared ones, which is the whole mechanism
  and needs nothing in adminizer. Two consequences: a transition that does not reach the server
  freezes the sidebar on the state the page was opened with, so an **address** is always a real
  visit while a tab or a filter is `history.replaceState` (`modules/lib/format.ts`) and nothing
  else; and since one component draws every address, a screen that does not take a `key` from the
  address keeps the *previous* page's props in `useState(initial)`. The first paint travels as
  props (`dataFor`), everything after it is the same `_method` RPC the old screens used, and the
  builder behind both lives beside `lib/runBoard.ts` / `lib/panel/*Panel.ts` rather than in the
  route body — the renderer must not import the route table. Three neighbouring rules guard the
  seams. The stylesheet of those modules is **global to the panel**:
  `moduleComponentCSS` is a `<link>` in `head` that stays on every page, ours or not, so
  `adminizer/styles/agentiz.css` carries no preflight and writes nothing into `:root`
  (`theme(reference)` + `@theme inline` *map* the panel's palette, never declare it), and our
  utilities sit in the `components` layer, **below** the panel's. A second global utility sheet is
  asymmetric: a class both sheets emit is decided by the panel, a class only the panel has we can
  override — which is how a module's `.hidden` once hid the panel's own sidebar on every Agentiz
  page with nothing logged. The same asymmetry means `hidden lg:block` never works here and says
  nothing about it; write `max-lg:hidden`. `assertModuleClassesCovered()` in `vite.config.ts` fails
  the build on both (a class with no rule in the built sheet, that pair inside one `className`),
  because a missing utility is invisible — the element simply renders unstyled. A model is
  registered for the panel's generic CRUD through `agentizModelConfig`
  (`lib/panel/modelConfigs.ts`), never `generateAdminizerModelConfig` directly: the generator
  spreads a model's own `@AdminizerModel` metadata **after** `options.override`, so a model
  declaring `navbar: { visible: true }` silently keeps its sidebar row, and a model registered
  around the wrapper both reappears in the sidebar and is missing from «Админ → Модели данных»,
  which is the section that replaced those rows. And an old screen address is a permanent **`302`**:
  those links are in notifications sent months ago, in the text of comments a pipeline wrote and in
  the `urls:` of help articles, so where each one leads now is one table (`lib/panel/legacyScreens.ts`)
  and one answerer (`lib/panel/legacyRedirect.ts`). It is **unconditional** — the old modules are
  gone, so "could not build the new address" cannot mean "render the old screen" any more: the
  caller names a `fallback` route, which must be one of the parameterless `ROOT_ROUTES`
  (`href` throws on a missing parameter, and a stale link would answer `500`). The redirect goes in
  the **render** branch of the old route and never beside its `_method` branches — those are the
  JSON API of the same screen, not addresses — and it is written as the handler's last statement,
  `return legacyRedirect(req, res, '<fallback>')`, because `res.redirect()` answers `undefined` and
  an `if (moved) return moved` once fell through into `Inertia.render` and killed the process on
  `ERR_HTTP_HEADERS_SENT`. Somebody else's address is not in that table at all (`/workflows` and
  `/workflow` are app-workflow's, `/model/AgentProject` is the panel's own CRUD form, which the
  assistant and every picker open). While the port was running the same table carried a `ported`
  switch — **one** boolean for both directions, because two would be a loop — and the lesson it
  left is worth keeping for the next staged migration: a flag like that is verified **on**, since
  while it is off the code behind it never runs, which is exactly how that `if (moved)` passed
  review. What the panel shows as waiting for a person is not a further rule here but the same
  `lib/inbox/` the phone reads (see the `InboxItem` bullet above): the sidebar badge, «Входящие»,
  the overview and a task's card all count it, and a second implementation of "что меня ждёт" is
  how a screen and a badge start disagreeing.
- The panel has **one** shell, and it is ours: `panelShell` in `layers/app-agentiz/lib/panel/panelShell.ts`
  (a raw function first in `adminizerMiddlewares`, so the app-adminizer dispatcher runs it on every
  request under the prefix) answers `GET /dashboard` with a session as `302` to the overview and, on
  every panel page outside `/agentiz`, puts the global-mode menu and the project switcher into the
  **shared** Inertia props (`req.Inertia.shareProps` merges over what adminizer's `bindInertia`
  shared a moment earlier). Without a session it does nothing, which is what lets adminizer's own
  `requireAuthUI` send the person to the login form and back to `/dashboard/` after it — nothing in
  the login controller knows our address. A page request under `/agentiz` without a session is a
  `302` to that same form with `redirectTo`, not a JSON `401`; the `_method` calls keep the 401.
  "Page" means `GET`, no `_method`, html in `Accept` or `X-Inertia` — everything else through that
  middleware must cost nothing, and a failure leaves the panel's own sidebar, never an error.
- Магазины проверяют приложение руками, поэтому на проде живёт **демо-проект с моками** и учётка
  ревьюера, которая, кроме него, не видит ничего (длинно:
  [`docs/guides/demo-workspace.md`](docs/guides/demo-workspace.md)). Собирается он MCP-действием
  `agentiz.seedDemo` (`lib/demo/demoWorkspace.ts`) — не сидом (на проде они выключены жёстко,
  `FORCE_SEED`) и не миграцией (её нельзя повторить, а демо надо возвращать в исходный вид перед
  каждой отправкой: прошлый ревьюер ответил на вопрос и принял заявку). Все id фиксированы с
  префиксом `demo-`, границей удаления служит `projectId` демо-проекта. Три инварианта, каждый из
  которых ломается молча: записи очереди лежат в `succeeded`, иначе `AgentJobReaperService`
  осиротит вопрос агента и блокирующая строка исчезнет сама; всё, что ревьюер может нажать, обязано
  отвечать 200 (поэтому в демо нет ни `AgentWorkspaceProposal`, ни удержанного диффа — их кнопки
  без воркера падают); даты дописываются молчащим `Model.update(..., { silent: true })`, потому что
  Sequelize штампует `updatedAt` и на `create`, и на `update`, и демо иначе читается как
  «всё случилось минуту назад». Учётку инструмент не создаёт: хэш пароля
  (`login + password + AP_PASSWORD_SALT`) знает Adminizer, а вторая копия этой логики стала бы
  второй правдой о паролях. На нашем проде её заводят **формой панели** (`Админ → System → Users`),
  потому что `adminizer.user` отказывается хэшировать без `AP_PASSWORD_SALT`, а он там не задан —
  вход считает хэш с литералом `"undefined"` на конце, и форма такой проверки не делает.
- The public project site — landing page at `/` plus the **English user documentation** under
  `/docs` — is the layer `layers/app-agentiz-site`, built the way restoapp-marketplace builds its
  storefront: React pages rendered by `@nodeknit/app-inertiajs` (SSR + hydration, bundled by
  Vite from the layer's own `web/`), served by this same server. Docs are markdown in
  `content/docs/`, rendered on the server (`lib/docs.ts`, raw HTML off). Three things bite:
  `web/dist` is gitignored and **must** be built (`npm run build:site`, done in the Dockerfile) or
  every site page answers 500 while the rest of the server is fine; locally `setDevENV` defaults
  `VITE_ENV=dev`, so the root `index.ts` attaches a Vite dev server after `lift()` instead; and
  `app-inertiajs` reaches tsx as a yarn **copy** in `node_modules`, outside every tsconfig, so
  without its built `dist/` + `index.js` shim the `@Collection` decorators arrive in the TC39
  protocol and the layer fails with a bare `TypeError` (same trap as `app-adminizer`, see its
  `index.js`). Links on the site are plain `<a>` — `app-inertiajs` does not speak the Inertia XHR
  protocol. The pages describe what a user sees and configures, not internals: a change to
  user-facing behaviour (spec fields, worker commands, env variables, node types) should be
  checked against the matching page. Rules for screenshots are in the layer's `README.md`.
- Keep documentation specific to Agentiz in `notes/` (a local symlink, not tracked).
- Do not commit or publish changes unless explicitly requested.

## Before pushing to `main`: no forgotten branches

Every push to `main` (this repo **and** the `mobile-client` submodule — a separate repository with
its own branches) starts with a sweep for work that never arrived there. A branch left "for later"
is how a finished fix sits beside `main` for months while the same bug is fixed again. Run it in
both repositories:

```bash
git fetch --all --prune
git worktree list                         # every extra worktree is a branch somebody is in
git branch --no-merged main -vv           # local branches with commits main does not have
git branch -r --no-merged origin/main     # the same on the remote
git log --oneline origin/main..main       # what this push will publish
git stash list                            # stashes are unmerged work too
```

and the worker directories that check out these repositories (`/prj/workspaces/agentiz-server`,
`/prj/workspaces/agentiz-app`, any perTask `<key>--<task>` clone): `status -s`, `branch -vv`,
`stash list` — they are owned by the worker's user, so add `-c safe.directory='*'`.

Every branch the sweep finds gets exactly **one** of three outcomes before the push, never "leave
it as is":

1. **Merge it** into `main` (rebase/resolve as needed) when its work is still wanted.
2. **Mark it a dead end** when it will not be done but is worth keeping for the record — an
   annotated tag in the `dead/` namespace that says why, then delete the branch (local and remote):
   ```bash
   git tag -a dead/<branch> <branch> -m "Dead end: <why it is not going to main>"
   git push origin dead/<branch>
   git branch -D <branch> && git push origin --delete <branch>
   ```
   The tag keeps the commits reachable and the reason findable (`git tag -l 'dead/*' -n9`), so
   the sweep stops reporting it.
3. **Delete it** when there is nothing in it worth keeping (already merged by content, a
   superseded experiment). `git branch --merged main` branches are deleted without asking.

A worktree whose branch is merged is removed (`git worktree remove <path>`, `git worktree prune`)
— check `status -s` there first; a `T` on `local_modules/*` is the symlink-vs-submodule swap and is
not work. Merging, tagging and deleting someone's branch are decisions for the user when the
branch is not yours or its fate is not obvious: list what you found and ask, don't skip the sweep
because of it. A branch whose name says it is a long-lived integration branch (`telegram/next` —
the worker directories run on it) is fine as long as it points at `main` or behind it.

## Debugging a run that "starts but nothing happens"

The full ship-and-verify loop lives in [`docs/deploy-debug-guide.md`](docs/deploy-debug-guide.md);
this is the triage that comes before it. Symptom: a run appears, no agent output ever shows up.
Read the run's own log first — it names the layer that gave up, and there are only four places it
can be. `agentiz.runDetails` is read-only and safe to call as often as needed:

```bash
source .env
curl -s -H "X-Mcp-Key: $MCP_KEY" -H 'Content-Type: application/json' \
  -d '{"limit":10}' https://agentiz.m42.cx/mcp/call/agentiz.runs
curl -s -H "X-Mcp-Key: $MCP_KEY" -H 'Content-Type: application/json' \
  -d '{"runId":"<id>"}' https://agentiz.m42.cx/mcp/call/agentiz.runDetails
```

The log lines are the checkpoints; the **last one present** tells you who failed:

| Last log line | Reached | Read next |
| --- | --- | --- |
| `Run created from spec ...` | server built the run, never queued a job | `AgentPipelineService.buildSnapshot` — spec/role/repository resolution |
| `Worker job queued` | job is in the queue, unclaimed | claim filters: `AgentWorkerApiService.claim()` **and** `AgentWorkerQueueService.claimLocalJob()`, plus the worker's `status`/`contactState`/`allowed*`/`requiredWorkerId` |
| `Worker job claimed by <worker>` | worker took it, died before reporting | worker-side preflight — `worker/src/agentiz_worker/main.py`, `workspace_git.py` |
| a `job.*` event (e.g. `Работа идёт в готовой папке воркера: ...`) | worker is executing | the executor/ACP session |

A run whose `stages[]` are all still `pending` while the run itself is `failed` never reached an
agent — the error is infrastructure, not the agent's output. `run.errorMessage` equals the job's
`lastError` in that case, so `agentiz.jobs` adds nothing; grep the string in the repo (`--include=*.ts
--include=*.py`, the worker is Python and easy to forget) to find the exact `throw`/`raise`.

### The worker-side preflight ladder

`workspace_git.preflight()` (`worker/src/agentiz_worker/workspace_git.py`) is where a
`worker_workspace` run dies before its first stage, and it fails one check at a time — fixing one
reveals the next, so expect several round trips rather than one root cause. In order: `rev-parse
--show-toplevel` (git must accept the checkout), a clean tree **including untracked files** when no
marker exists yet, `symbolic-ref HEAD` (no detached HEAD), `_verify_remote`, then `ls-remote` — local
`HEAD` must equal the remote branch head, which means the worker needs working push-side credentials
just to *start*, not only to push.

Reproduce each check as the **worker's** user, not yours — the worker is a separate install with its
own `HOME`, so per-user git config and SSH identities differ from the shell you are typing in
(`ps -eo user,pid,cmd | grep agentiz_worker` gives the user; the install lives under
`~<user>/.local/share/agentiz-worker`, config in `~<user>/.config/agentiz/worker.json`):

```bash
sudo -u <worker-user> git -C <workspace> rev-parse --show-toplevel     # dubious ownership?
sudo -u <worker-user> git -C <workspace> status --porcelain=v1 -uall   # must be empty
sudo -u <worker-user> git -C <workspace> ls-remote --heads origin      # credentials reachable?
sudo -u <worker-user> git config --global --list --show-origin | grep safe.directory
```

`detected dubious ownership` means `.git` is owned by a different user than the worker runs as — check
`.git` itself, not just the workspace directory; they can differ when a human created the checkout and
the worker inherited it. The host convention here is a `safe.directory` entry in the **worker user's**
`~/.gitconfig` (verify with `--show-origin`; `sudo -u` alone does not guarantee the `HOME` you assume).
A `sudo -u` shell also has no ssh-agent socket, so a `Permission denied (publickey)` from that command
is not proof the worker itself lacks access — settle it against the socket the running process actually
holds (here: a gpg-agent one, and it turned out to hold no identities at all):

```bash
sudo -u <worker-user> bash -c 'tr "\0" "\n" < /proc/<worker-pid>/environ | grep SSH_AUTH_SOCK'
sudo -u <worker-user> bash -c 'export SSH_AUTH_SOCK=<that socket>; ssh-add -l; ssh -o BatchMode=yes -T git@<host>'
```

A dirty workspace is not necessarily junk: a run that succeeded while git delivery was broken leaves
its whole output uncommitted there. Read `agentiz.runs` for the last `succeeded` run on that path
before cleaning anything.

### A workspace still held by an earlier proposal

`Workspace is reserved by proposal <id>` (no workspace name in the text — the quoted variant comes
from the server, this one from the worker's on-disk marker) names a proposal from a **previous** run
on that directory, never the run you are reading: that run's own proposal is already `rejected`,
which is why the message reads as though a resolved proposal were blocking. Find the actual holder
and release it, both through MCP:

```bash
curl -s -H "X-Mcp-Key: $MCP_KEY" -H 'Content-Type: application/json' \
  -d '{"holding":true}' https://agentiz.m42.cx/mcp/call/agentiz.proposals
curl -s -H "X-Mcp-Key: $MCP_KEY" -H 'Content-Type: application/json' \
  -d '{"action":"reject","proposalId":"<id>"}' https://agentiz.m42.cx/mcp/call/agentiz.manageProposal
```

`reject` queues `workspace_reset` on the owning worker; the reservation and the marker are dropped
only when that job reports success, so watch `agentiz.jobs`. `approvable:false` in the listing means
approve is closed for good on that revision — a run that failed before changing anything leaves an
empty diff, and reject is then the only exit.

`reject` is a *review* decision and answers 409 in every status where nobody is reviewing anything
(`working`, `continuing`, `apply_queued`, `reset_queued`) — which is exactly where a cancelled run
or a dead worker leaves a proposal that still holds its directory. `release` is the exit from those:

```bash
curl -s -H "X-Mcp-Key: $MCP_KEY" -H 'Content-Type: application/json' \
  -d '{"action":"release","proposalId":"<id>"}' https://agentiz.m42.cx/mcp/call/agentiz.manageProposal
```

It stops whatever is still queued and queues the same reset, so the reservation still falls away
with the worker's report — `force: true` skips the worker entirely and drops the reservation now,
which is only right when that machine is not coming back: the files stay exactly as they were and
the next run there fails on a workspace that is not clean until somebody cleans it. The same two
buttons sit on the run screen under the proposal card, and a *safe* release is refused while a
worker still holds a live lease on the directory (the job is asked to stop; retry once it has).

None of this destroys work, which is what makes it safe to do automatically: `workspace_reset`
**stashes** the directory (`git stash push -u`, plus `refs/agentiz/abandoned/<proposalId>` when the
agent had committed) before restoring it to the base. The receipt lands on the proposal as
`stashSha`/`abandonedRef` and in the run log — the stash *commit*, not `stash@{0}`, because the
positional name shifts under the next stash. That is also why cancelling a run now settles its
proposal instead of leaving it in `working`: `cancelRun` releases it whenever it terminates the run
itself, and leaves it alone when the worker is still executing and will report anyway.

Two invariants hold the whole thing up, and both are easy to break by adding an innocent-looking
check:

1. **A `workspace_reset` must never be refusable.** A reset that cannot run is a reservation that
   cannot be released, and every refusal added to that path is a new way to wedge a directory with
   `force` as the only exit. So `run_action` asks `job_kind == "workspace_reset"` before every
   check it inherited from the push path: a missing or foreign marker answers *success* ("this
   proposal no longer holds the directory"), an unreadable marker, a moved remote, a base that
   drifted from the database and a tree that changed after review are all ignored, and the reset
   targets the **marker's** base rather than the proposal's — the marker is what this checkout
   actually started from. Nothing is lost by being permissive here, because the stash happens
   first.
2. **The stash is always nameable from the server.** `workspaceStashLabel()` in
   `lib/workspaceGit.ts` spells the same string as `_stash_workspace` in the worker, from data the
   server already holds, so even the one case that produces no sha — `force`, which by definition
   has no worker — records the label the stash will get, and a person can find it with `git stash
   list`. The sha arrives later anyway: the next pipeline run on that directory is what stashes a
   force-released leftover (`staleMarkerAllowed`), and it reports `recoveredStash` back, which
   `AgentWorkerApiService.recordRecoveredStash` files under the proposal it belonged to — on the
   failure path too, since whether *that* run worked has nothing to do with the work it found.

Reaching one of those statuses is not supposed to need a human at all: `AgentJobReaperService`
sweeps them. A proposal left `working` after its run ended gets the reset queued for it, and a
decision whose action job no worker ever claimed (`attempt` still 0 —  the lease machinery never
sees it) reopens as `push_failed`/`reset_failed` after `AGENTIZ_PROPOSAL_ACTION_TIMEOUT_MS`
(15 min). Neither arm ever clears `reservationKey` itself: the worker's on-disk marker outlives the
row, so an automatic release would trade this block for a less legible one. The counterpart on the
worker is `staleMarkerAllowed` in the job snapshot — set when the reservation table shows nobody
holding the path, which is what lets a force-released directory drop the marker its proposal never
got to remove.

Before debugging code, check that prod is actually running the code you're reading — these drift
independently and a fix pushed after the failed run explains the failure without any bug:

```bash
curl -s -H "X-Mcp-Key: $MCP_KEY" -d '{}' https://agentiz.m42.cx/mcp/call/agentiz.overview   # server.gitSha / buildTime
curl -s -H "X-Mcp-Key: $MCP_KEY" -d '{}' https://agentiz.m42.cx/mcp/call/agentiz.workers    # items[].version = agentiz-worker/<v>+<sha>
```

Compare both against `git log`, and compare `buildTime` against the run's `createdAt`. If the error
string is absent from the working tree, `git log -S'<error text>'` dates its removal — that is the
commit that has to be deployed, and the worker is a **separate** deploy from the server. Only after
both SHAs match the code you're reading is a re-run (`agentiz-actions.runTask`) evidence of anything.

A prod SHA that lags the branch you're on usually means **no build was ever triggered**, not a broken
one — check that before reading CI logs for a failure that does not exist:

```bash
gh run list --branch "$(git branch --show-current)" --limit 5   # empty output = never built
gh pr list --state all --limit 5
```

`.github/workflows/container.yml` (the server image) fires only on push to `main`/`master`, on `v*`
tags, on `pull_request` and on `workflow_dispatch`; `worker-release.yml` only on the `worker` /
`worker-v*` tags. A feature branch with no PR therefore produces no run at all, and prod keeps
serving the last `main` build — consistent, just old. Ways forward: `gh pr create --fill` (runs the
checks, publishes no branch image), `gh workflow run container.yml --ref <branch>`, or merge to
`main`. The worker is a separate deploy either way.

## Calling the Agentiz MCP endpoint

- Base URL: `https://agentiz.m42.cx/mcp`. Auth via header `X-Mcp-Key: <MCP_KEY>` (or query param
  `mcp_key=...`) — the key lives in `.env` as `MCP_KEY` (`MCP_ADMIN_KEY` is a separate key and did
  not authenticate against this endpoint). Never hardcode the key value in tracked files; read it
  from `.env` at call time.
- `GET /mcp` returns the compact tool catalogue (groups + tool list). Without a valid key it only
  shows the public `general` group (just `health`). With a valid key it also shows `agentiz`
  (read-only: overview, projects, tasks, runs, runDetails, configuration, pipelineSpecSchema,
  workers, workerDetails, jobs, proposals, workflows, workflowDetails, workflowSchema) and
  `agentiz-actions` (state-changing: sync, runTask, cancelRun, manage, manageWorker,
  manageProposal, manageWorkflow, fireWorkflowTrigger, cancelWorkflowRun), plus more `general`
  tools (adminizer.user, system.listApps, system.toggleApp).
- `PipelineSpec.spec` is validated against `layers/app-agentiz/schemas/pipeline-spec.schema.json`.
  Anything writing a spec — the MCP `agentiz.manage` tool, Adminizer's generic CRUD, the admin
  assistant's `create_model_record` skill — reads that shape through `agentiz.pipelineSpecSchema`,
  which also returns the project's role keys and worker workspaces. Rejections carry the failing
  fields and that tool name in `error.message`, because those callers surface nothing else.
- `GET /mcp/group/:group` returns full schemas for one group.
- `POST /mcp/call/:toolName` calls a tool with a JSON body.
- Example:
  ```bash
  source .env
  curl -s -H "X-Mcp-Key: $MCP_KEY" https://agentiz.m42.cx/mcp
  ```
- The auth status has appeared as `unauthenticated` on a first request and `authenticated` on an
  immediate retry with the same key — treat a stale/cached-looking `unauthenticated` response as
  worth one retry before assuming the key is wrong.

## Signing in to the admin UI (Playwright)

- Driving the Adminizer dashboard (`/dashboard`) through Playwright needs a login. The credentials
  live in `.env` as `ADMIN_CREDS`, in `login:password` form — read them from there at call time
  (`source .env`), same rule as `MCP_KEY`: never hardcode the value in a tracked file.
- An agent inside a run reaches Agentiz through the **Agent API** (`/api/agentiz/agent/v1`,
  `lib/agentApi/`), never through `MCP_ADMIN_KEY`: its run token (`spec.agentApi: true`, issued with
  the job secrets) is scoped to the run's project by construction — no request carries a
  `projectId` — and dies with the run. Long form: [`docs/guides/agent-api.md`](docs/guides/agent-api.md).
  The worker exports it as process environment for host stages, which is why its parallelism
  (`slots`) is processes and must stay so.
- `finalAction.requirePass` gates delivery on the verdict: on anything but `pass` the diff is stored
  and nothing is committed, pushed or opened. Both result paths check it —
  `AgentPipelineService` (in-process) and `AgentWorkerApiService` (remote worker) — through
  `AgentPipelineService.verdictBlocksDelivery`; a third place that applies a final action must too.
- Which harness (Claude Code, Codex, …) a stage runs under is decided **once, when the run is queued**
  (`AgentWorkerJobBuilder.buildSnapshot` → `HarnessPolicyService.plan` → `chooseStageHarness` in
  `lib/harnessPolicy.ts`), strongest first: the launch's `harness`, the task's `engine:<key>` tag,
  `stages[].harness`, the project's `harnessPolicy`, the role's own `config.acpCommand`. The worker
  never sees the policy — it launches `agent.config.acpCommand` from the snapshot. A role declares
  the other harnesses it can run under in `config.harnesses` (validated on save: a variant's command
  must derive the same key it is filed under, because gating and subscriptions are scoped by that
  key). A model written for one harness (`AgentRole.model`, `stages[].model`) is never carried to
  another. Anything new that picks a harness goes through `chooseStageHarness`, not a second copy of
  the order. Long form: [`docs/guides/harness-policy.md`](docs/guides/harness-policy.md).
- A flow reads subscription limits only through the nodes in `lib/workflow/capacityNodes.ts`
  (`agentiz.capacity.window` / `.check`, `agentiz.project.idle`, `agentiz.cooldown`), whose window
  arithmetic is the pure `lib/capacityWindows.ts`. A trigger that decides by polling keeps «already
  fired» in `agentiz_workflow_marks`, never in memory: the engine's data store is in-memory, and a
  restart must not repeat a point. `AgentRunJob.result` is stored through `compactJobResult` — a new
  place that writes a worker's result to a JSONB column must too (Postgres refuses a value over
  268 MB). Long form: [`docs/guides/capacity-nodes.md`](docs/guides/capacity-nodes.md).
