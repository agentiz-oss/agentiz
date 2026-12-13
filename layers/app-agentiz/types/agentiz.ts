/**
 * Shared domain types for app-agentiz.
 *
 * Naming note: models are prefixed `Agent*` (AgentTask, AgentRun, ...) even though this app
 * lives in its own namespace so its model names remain unique process-wide.
 */

export type GitProviderType = 'github' | 'gitlab';

/**
 * Lifecycle of one authorized account at a hosting platform. `expired` means the stored token is
 * past its lifetime and could not be refreshed, `revoked` that it was deliberately withdrawn —
 * both need a fresh authorization, but only the second one is somebody's decision.
 */
export type GitConnectionStatus = 'active' | 'expired' | 'revoked' | 'error';

export interface GitConnectionSecrets {
  accessToken?: string;
  refreshToken?: string;
}

/** What a repository linked to a project is used for inside the pipeline. */
export type ProjectRepositoryRole = 'source' | 'target' | 'both';

export interface ProjectRepositoryConfig {
  /** Minimum seconds between task syncs of this link; 0/absent = every scheduled tick. */
  pollIntervalSec?: number;
  /** Raw passthrough filter for the platform's issue listing (state, labels, milestone, ...). */
  query?: Record<string, unknown>;
  /** Branch commits are based on; falls back to the repository's own default branch. */
  defaultBranch?: string;
}

/**
 * Where the two repository watchers left off (`AgentRepository.watchCursor`).
 *
 * One cursor per repository rather than per project link: the poll and the webhook are two sources
 * of one fact, and it is the shared cursor that makes them one — what a delivered hook already
 * advanced, the next poll sees as unchanged and stays silent about. A repository linked to two
 * projects is therefore read from the platform once.
 *
 * An absent cursor means "never looked": the first pass only fills it and emits nothing, or every
 * connected repository would raise its whole branch history and every finished CI run at once.
 */
export interface RepositoryWatchCursor {
  /** branch name -> the head we last reported. A deleted branch is removed, never reported. */
  branchHeads?: Record<string, string>;
  /** Highest CI run id already reported; runs are emitted in ascending id after it. */
  lastCiRunId?: number | null;
  checkedAt?: string;
}

/**
 * The webhook this repository is watched through, when one could be installed
 * (`AgentRepository.webhook`).
 *
 * One hook per repository, not per project link, for the same reason the cursor is: the delivery is
 * one, the fan-out over projects happens here. `secret` never leaves the server — it is what the
 * signature of an incoming delivery is checked against, and every read path masks it.
 *
 * `lastError` is the whole point of the row being visible: a connection whose scope was trimmed, or
 * a server GitHub cannot reach, must degrade to the poll and *say so*, rather than look installed.
 */
export interface RepositoryWebhookState {
  /** Numeric hook id at the platform, as a string — GitHub numbers hooks, GitLab numbers them too. */
  hookId?: string | null;
  /** The webhook endpoint row (app-agentiz-webhooks) this repository's deliveries arrive on. */
  endpointId?: string | null;
  url?: string | null;
  secret?: string | null;
  installedAt?: string | null;
  /**
   * The event names the hook was installed with.
   *
   * Stored so that adding a fact to the watched set upgrades hooks that already exist: without it
   * the reconciler's "already installed at this URL" fast path is indistinguishable from "already
   * installed with the right events", and every repository linked before the change would keep
   * delivering the old set forever. Absent = installed before this field, i.e. stale by definition.
   */
  events?: string[] | null;
  lastDeliveryAt?: string | null;
  /** Why the hook is not installed (or stopped working). `null` = it is fine. */
  lastError?: string | null;
}

/** Internal lifecycle of a synced tracker task, independent from the tracker's own status field. */
export type AgentTaskStatus =
  | 'new'
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'waiting_review'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'ignored';

/** Operator-set urgency, independent of anything the upstream tracker reports. */
export type AgentTaskPriority = 'low' | 'normal' | 'high' | 'urgent';

/** Who wrote a task comment: a person, a pipeline run, or the platform itself. */
export type AgentTaskCommentAuthorKind = 'human' | 'agent' | 'system';

/**
 * Where a comment was written. Orthogonal to `AgentTaskCommentAuthorKind`: a person commenting in
 * GitLab is `human` + `remote`, the same person commenting in Agentiz is `human` + `local`.
 */
export type AgentTaskCommentOrigin = 'local' | 'remote';

export type AgentRunStatus = 'pending' | 'running' | 'waiting_input' | 'succeeded' | 'failed' | 'cancelled';

export type AgentRunTrigger = 'sync' | 'manual' | 'webhook' | 'schedule' | 'human_comment';

/**
 * Machine-readable pass/fail read off a verdict stage's own output (see lib/runVerdict.ts).
 * `null` covers two cases on purpose, indistinguishable to every consumer: no stage asked for a
 * verdict, or one did and never produced a usable marker.
 */
export type AgentRunVerdict = 'pass' | 'fail';

export type AgentStageStatus = 'pending' | 'running' | 'waiting_input' | 'succeeded' | 'failed' | 'skipped';

export type AgentRunInteractionKind = 'elicitation';
export type AgentRunInteractionStatus =
  | 'pending'
  | 'answered'
  | 'delivered'
  | 'cancelled'
  | 'expired'
  | 'orphaned';
export type AgentRunInteractionAction = 'accept' | 'decline' | 'cancel';

export type AgentRunLogLevel = 'debug' | 'info' | 'warn' | 'error';

export type AgentRunJobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'released'
  | 'dead';

export type AgentRunJobKind = 'pipeline' | 'workspace_commit_push' | 'workspace_reset' | 'workspace_remove';

export type AgentWorkspaceProposalStatus =
  | 'working'
  | 'waiting_review'
  | 'continuing'
  | 'apply_queued'
  | 'applying'
  | 'pushed'
  | 'push_failed'
  | 'reset_queued'
  | 'resetting'
  | 'rejected'
  | 'reset_failed';

/**
 * Lifecycle of a worker identity, modelled on GitLab runners: an admin creates the worker in the
 * panel and it is `active` from that moment — there is no approval step, because creating it *is*
 * the authorisation. `paused` workers authenticate but receive no jobs, `revoked` ones have no
 * token left and fail auth.
 */
export type AgentWorkerStatus = 'active' | 'paused' | 'revoked';

/**
 * Connectivity, derived from `lastSeenAt` rather than stored: a worker that was created but has
 * never called the API is `never_contacted`, one that stopped polling goes `offline`.
 */
export type AgentWorkerContactState = 'never_contacted' | 'online' | 'offline';

/** `local` is the in-process queue drainer, `external` is a self-enrolled remote worker. */
export type AgentWorkerKind = 'local' | 'external';

export interface AgentWorkerCapabilities {
  /** Executor kinds the worker can run, e.g. ["openhands"]. Informational for now. */
  executors?: string[];
  /** How many jobs the worker is willing to run in parallel. Informational for now. */
  maxConcurrency?: number;
  /** IANA zone the worker machine reports; limit providers use it to parse local reset times. */
  timezone?: string;
  [key: string]: unknown;
}

/** Provider brand of a harness subscription — picks the icon and the provider plugin. */
export type HarnessSubscriptionProvider = 'anthropic' | 'openai' | 'google' | 'other';

/**
 * How the account authenticates, because the limit regimes differ in kind: a `subscription`
 * account lives under 5h/weekly windows, an `api-key` one under RPM/TPM rate limits. Providers
 * read it when classifying a refusal.
 */
export type HarnessSubscriptionAuthKind = 'subscription' | 'api-key';

/** Where the latest limit knowledge came from. */
export type HarnessSignalSource = 'failure' | 'report' | 'refresh' | 'manual' | 'schedule';

/** Declared reset moment of a subscription's window, applied by the capacity sweep. */
export type HarnessResetSchedule =
  | { kind: 'weekly'; day: 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'; time: string; timezone: string }
  | { kind: 'cron'; expr: string; timezone: string };

/** Last observed abstract state of one limit window, cached on the subscription for UI and gates. */
export interface HarnessWindowState {
  key: string;
  label?: string;
  usedPercent?: number;
  /** ISO date string in storage. */
  resetsAt?: string | null;
  /** Display reading of `usedPercent`; absent = 'used'. See HarnessLimitWindow.meter. */
  meter?: 'used' | 'remaining';
  /** Session-window length of the plan, when it has one; absent = no such unit. */
  sessionWindowMinutes?: number;
  observedAt?: string;
  source?: HarnessSignalSource;
}

/**
 * Outcome of the one thing the server ever asks a worker to *do* about limits: open a session
 * window (`openWindow` on a usage report — see `lib/harnessAlign.ts`). The worker reports it back
 * on its next report, because a poke that fails silently is otherwise visible only in that
 * machine's journal, while the server keeps believing the request was carried out.
 */
export interface HarnessPokeResult {
  /** ISO moment of the attempt, as the worker saw it. */
  at: string;
  ok: boolean;
  /** One already-truncated line; absent when the attempt worked. */
  error?: string | null;
  /** Which machine tried — one subscription can be bound to several workers. */
  workerId?: string | null;
  /** ISO start of the current failure streak; null while the last attempt succeeded. */
  failedSince?: string | null;
}

/**
 * Whether the harness on **one machine** can authenticate at all — deliberately not a property of
 * the subscription next to `exhaustedUntil`.
 *
 * A usage limit belongs to the account: two workers logged into the same Claude account run out
 * together. An authorization belongs to the machine: the OAuth credential lives in that worker's
 * `~/.claude`, and one machine being logged out says nothing about its sibling. Hence this lives
 * on `AgentWorkerHarness`, and the only exit from `expired` is a person opening a browser **on
 * that machine** — no reset time exists, so it is never a deferral with an ETA.
 *
 * `null` means nobody has said anything (a worker too old to report it, or a harness that has
 * never been looked at) and is treated exactly as it was before this field existed: healthy.
 */
export type HarnessAuthState = 'ok' | 'expired';

/** Per-window preventive stop: close the gate when a window reaches the threshold. */
export type HarnessStopPolicy = Record<string, { pauseAtUsedPercent: number }>;

/**
 * Why a queued job is parked: a harness limit, a closed working-hours window, or a harness whose
 * credential on that machine has died. The third one is the odd one out on purpose — it carries
 * no `waitingUntil`, because only a person logging in ends it.
 */
export type AgentJobDeferReason = 'harness_limit' | 'schedule_window' | 'harness_auth' | 'workspace_reserved';

/** A named, administrator-configured ACP runner available on one worker. */
export interface AgentWorkerExecutor {
  /** Stable identifier used when a person selects this runner for a manual launch. */
  key: string;
  /** Human-readable label, for example "Claude" or "Codex". */
  title?: string;
  /** ACP command owned by the worker administrator, never supplied by a run request. */
  acpCommand: string[];
}

/**
 * How hard the agent is asked to think for this run, in one vocabulary for every harness.
 *
 * The spelling is Codex's (`reasoning_effort`), because that one is a protocol value rather than
 * a wording: codex-acp takes exactly these four. Every other harness maps them in the worker —
 * Claude Code has no such config option and gets a thinking budget instead.
 */
export type AgentReasoningLevel = 'low' | 'medium' | 'high' | 'xhigh';

/**
 * What a person chose for one manual launch, over what the pipeline spec and the role say.
 *
 * Every field is optional and independent: picking a model must not force a worker pin, and
 * picking a runner must not force a model. `workerId`/`executorKey` still travel together —
 * an executor is named on exactly one worker, so choosing one *is* a worker pin: another machine
 * may not have that runner installed. `model`/`reasoningLevel` apply to every stage of the run;
 * a per-stage choice belongs in the spec (`spec.stages[].model`), not in a launch dialog.
 */
export interface AgentRunExecutorOverride {
  workerId?: string;
  executorKey?: string;
  /**
   * Run every stage of this launch under this harness (`claude`, `codex`, …), taken from the
   * variants the roles declare in `config.harnesses` (see `lib/harnessPolicy.ts`). Unlike
   * `executorKey` it names no worker and no command — it only selects among what an administrator
   * already configured on the role — so it pins nothing. The strongest of the harness selectors:
   * it beats the task's `engine:` tag, the stage's `harness` and the project's policy.
   */
  harness?: string;
  /** Overrides `spec.stages[].model` and the role's model for this run only. */
  model?: string;
  reasoningLevel?: AgentReasoningLevel;
}

/**
 * One harness a role can run under, declared in `AgentRole.config.harnesses[<key>]`. The role keeps
 * one prompt; only *how it is launched* differs. `acpCommand` must be a command whose harness key
 * (`lib/harness.ts`) equals `<key>` — validated on save, because capacity gating works by that key.
 */
export interface RoleHarnessVariant {
  acpCommand: string[];
  /** The model id this harness understands. Absent = the harness's own default (never the role's model). */
  model?: string;
  reasoningLevel?: AgentReasoningLevel;
}

export type RoleHarnesses = Record<string, RoleHarnessVariant>;

/** Which stages a policy rule is about. Every given condition must hold; none given = every stage. */
export interface HarnessRuleWhen {
  /** `stages[].agentRoleKey` is one of these. */
  roles?: string[];
  /** The task carries at least one of these tags (case-insensitive). */
  tags?: string[];
  /** `stages[].role` (the display name: `do`, `review`, …) is one of these. */
  stageRoles?: string[];
  /** `true` = only stages that ask for a verdict (reviewers); `false` = only the others. */
  verdict?: boolean;
}

/**
 * What a rule or the default does. A bare string is `{ prefer: [key] }`.
 *
 * `prefer` walks its list and takes the first harness that may take work now; `balance` takes the
 * one furthest below its caps. A harness "may take work" when the role supports it, its binding is
 * not gated (exhausted, disabled, needs login) and none of its `limits` windows is at its cap.
 */
export interface HarnessChoice {
  prefer?: string[];
  balance?: string[];
  /**
   * The harness is whatever the project's text workflow variable of this key holds right now
   * (`codex`, `claude`, …): one knob a person turns by hand, no capacity logic. Exclusive with
   * `prefer` / `balance`. An empty or unknown value leaves each role on its own harness.
   */
  variable?: string;
  /** Prefer a harness other than the previous stage's — a reviewer on a different model than the author. */
  differFromPrevious?: boolean;
}

export interface HarnessPolicyRule {
  when?: HarnessRuleWhen;
  use: string | HarnessChoice;
  /** Shown in the run log next to the decision. */
  note?: string;
}

/**
 * A project's logic for choosing a harness, stored on `AgentProject.harnessPolicy` and evaluated
 * when a run is queued (`services/HarnessPolicyService.ts`). Rules are tried in order, first match
 * wins; `default` covers the rest; with neither, the role's own harness runs, as without a policy.
 */
export interface HarnessPolicy {
  enabled: boolean;
  rules?: HarnessPolicyRule[];
  default?: string | HarnessChoice;
  /**
   * Caps per harness and window key, in percent used: `{ claude: { "5h": 75, weekly: 80 },
   * codex: { "codex:primary": 70 } }`. Window keys are the ones `agentiz.capacity` prints. A window
   * the subscription never reported is not capped.
   */
  limits?: Record<string, Record<string, number>>;
}

/**
 * A prepared directory on the worker's own machine, declared by an admin on the worker record.
 *
 * This is what makes a pipeline able to work "in place" instead of against a hosted repository:
 * the environment (dependencies, .env files, a git checkout somebody maintains by hand) already
 * exists on that host, and the pipeline only names it. `key` is what a pipeline stores, so it must
 * stay stable when the path is corrected.
 */
export interface AgentWorkerWorkspace {
  key: string;
  path: string;
  label?: string;
  description?: string;
  /**
   * The project this directory belongs to. Absent = shared, the behaviour before this field
   * existed; set, and only that project's pipeline specs may run here — see
   * `lib/workspaceOwnership.ts`.
   */
  projectId?: string | null;
  /** Git operations are an explicit operator grant, never implied by merely exposing a path. */
  git?: {
    pushEnabled: boolean;
    remote?: string;
  };
}

/** What happens to the run when a stage fails. */
export type StageFailurePolicy = 'stop' | 'continue';

/**
 * Development runner selected by a pipeline stage.  It is deliberately a pipeline property:
 * a role describes an agent, while this decides where OpenHands executes it.
 *
 * This is only the stage-0 spike contract. ACP command and credentials remain owned by the
 * role/worker protocol.
 */
export interface PipelineStageRuntimeDef {
  mode: 'host' | 'docker';
}

export interface PipelineStageDef {
  order: number;
  /** Free-form role name used for display/log grouping, e.g. "investigate" | "decide" | "fix" | "commit". */
  role: string;
  /** Key of the AgentRole (scoped to the same project) that provides prompt/model/tools for this stage. */
  agentRoleKey: string;
  /**
   * Overrides the role's own `model` for this stage only. Absent = the role's model, which is
   * unchanged behaviour for every spec written before this field. Applied to the ACP session after
   * it starts (`acp_model` on the worker's ACPAgent) — the executor picks the concrete model id, so
   * this is free-form text rather than an enum here.
   */
  model?: string;
  /**
   * Which harness runs this stage: a key from the role's `config.harnesses` (or the role's own
   * harness), or `auto` to leave the choice to the project's harness policy. Absent = the policy
   * decides when the project has an enabled one, otherwise the role's own harness — what every spec
   * written before this field did. A `model` set on the stage applies only while the stage runs
   * under the role's own harness: a Claude model id means nothing to Codex.
   */
  harness?: string;
  onFail: StageFailurePolicy;
  /**
   * Ask this stage's agent for a machine-readable `AGENTIZ_VERDICT: pass|fail — reason` marker
   * (see `lib/runVerdict.ts`) instead of relying on prose. Absent/false = unchanged behaviour:
   * nothing is added to the prompt, the worker makes no fallback attempt, and `AgentRun.verdict`
   * stays `null` — the same "not asked" value as a stage that never sets this field.
   */
  verdict?: boolean;
  /** Selects the workspace used by the worker. */
  runtime: PipelineStageRuntimeDef;
}

/**
 * `commit` pushes straight onto the target branch without opening anything for review;
 * `commit_and_pr` keeps the agent's work on its own branch and opens a PR/MR from it.
 */
export type PipelineFinalActionType = 'commit_and_pr' | 'commit' | 'comment_only' | 'none';

export interface PipelineFinalActionDef {
  type: PipelineFinalActionType;
  branchPrefix?: string;
  /** Target branch for `commit`. Defaults to the branch the run took its code from. */
  branch?: string;
  commitMessageTemplate?: string;
  pullRequestTitleTemplate?: string;
  /**
   * Hold the change in Agentiz instead of pushing it. The diff is stored either way (see
   * AgentRunDiff); with this on, nothing reaches the repository until somebody applies it.
   */
  requireApproval?: boolean;
  /**
   * Gate the final action on the run's verdict: anything but `pass` (a `fail`, or no marker at all)
   * skips the commit/push/PR, keeps the stored diff, and returns the task to `new`. Needs a stage
   * with `verdict: true`; repository source only — see PipelineSpecValidation.
   */
  requirePass?: boolean;
  /** Worker-workspace delivery target. Repository-source pipelines keep using branch/branchPrefix. */
  targetBranch?: {
    mode: 'current' | 'new';
    prefix?: string;
  };
  /**
   * worker_workspace + commit + `targetBranch.mode: "new"` only: once the worker has pushed the
   * branch, the server opens a pull request from it against the base, through the repository the
   * spec pins in `source.repositoryId`. Absent = the branch is pushed and nothing else happens,
   * exactly as before the field existed.
   */
  openPullRequest?: boolean;
}

/**
 * Where the code a run works on comes from.
 *
 * `repository` is the historical behaviour: the project's git provider decides what the run sees.
 * `worker_workspace` skips hosting entirely — the run is pinned to one worker and executes in a
 * directory that already exists on that machine.
 */
export type PipelineSourceKind = 'repository' | 'worker_workspace';

/**
 * Names the directory a `worker_workspace` run works in. Exactly one of `workspaceKey` or `path`
 * is set: `workspaceKey` looks up a directory the worker operator declared in advance
 * (`AgentWorker.workspaces[].key`); `path` is an absolute path given directly by the spec, with no
 * declaration on the worker required.
 */
export interface PipelineWorkerWorkspaceDef {
  workerId: string;
  /** Key of an entry in the worker's declared Workspaces list. Mutually exclusive with `path`. */
  workspaceKey?: string;
  /** Absolute path on the worker's machine, given directly by the spec. Mutually exclusive with `workspaceKey`. */
  path?: string;
  /**
   * Only meaningful with `path`: create the directory if it does not exist instead of failing.
   * Ignored with `workspaceKey` — a declared directory is expected to already exist, so a typo
   * there should surface as an error rather than a silently created empty tree.
   */
  createIfMissing?: boolean;
  /**
   * What to do about work already in the directory when a run starts — work the agent did not do.
   *
   * Absent means `true`: it goes into a `git stash` (named after the proposal, sha in the run log)
   * and the run starts from a clean tree. Refusing instead used to be the only behaviour, and it
   * stopped runs over a file somebody forgot to commit weeks ago. `false` restores that refusal for
   * a directory whose contents must never be moved without a human looking first.
   */
  stashDirty?: boolean;
  /**
   * Every task gets its own directory, cloned from the named one into
   * `<worker root>/<key>--<task id>` and removed after its pull request is merged
   * (`AgentTaskWorkspaceService`). Absent = the named directory itself, as before the field existed.
   */
  perTask?: boolean;
}

export interface PipelineSourceDef {
  /** Absent means `repository`, so every spec written before this field keeps its meaning. */
  kind?: PipelineSourceKind;
  /** Required when kind is `worker_workspace`, ignored otherwise. */
  workspace?: PipelineWorkerWorkspaceDef;
  /**
   * Which of the project's repositories this pipeline works on (`AgentRepository.id`).
   *
   * Absent = the repository the task itself came from, which is the historical behaviour and the
   * right default for a project whose tasks and code live together. Setting it is for the case
   * where they do not: tasks arrive from one place, the code being changed is somewhere else.
   *
   * Only a repository already linked to the same project is accepted — a pipeline must not be able
   * to reach a repository the project was never given.
   */
  repositoryId?: string;
  /**
   * Default branch for this pipeline. Absent = the repository's own default branch.
   *
   * Only the *default* lives here: a task may carry its own branch (`AgentTask.branchRef` or a
   * `branch:<ref>` tag), which wins unless `allowTaskOverride` is explicitly false — that is for a
   * project which must always build from one branch.
   */
  branch?: string;
  allowTaskOverride?: boolean;
}

/**
 * What runs a hook script. `bash` is the everyday case; `node` is there because a project that
 * already has a JS toolchain should not have to shell out to use it.
 *
 * The value picks the interpreter directly rather than reading a shebang out of the script: the
 * worker writes the script to a temporary file and invokes the interpreter by absolute path, so a
 * script can never select its own interpreter (`#!/usr/bin/env anything`) on the operator's machine.
 */
export type PipelineHookInterpreter = 'bash' | 'node';

/**
 * A script the pipeline runs around its stages, in the same directory the agent works in.
 *
 * Values reach the script as ordinary environment variables (`$AGENTIZ_TASK_TITLE` and friends,
 * see lib/hookEnv.ts), never as text substituted into the source. A task title is attacker-supplied
 * in any project that syncs issues, and pasting it into a shell script would make every such title
 * a command.
 */
export interface PipelineHookDef {
  interpreter: PipelineHookInterpreter;
  /** Source as typed in the editor, without a shebang line — the worker adds one. */
  script: string;
  /** Wall-clock limit. Absent = DEFAULT_HOOK_TIMEOUT_SEC; a hook is not where a run should hang. */
  timeoutSec?: number;
  /** `stop` (default) fails the run on a non-zero exit; `continue` logs it and carries on. */
  onFail?: StageFailurePolicy;
}

/**
 * `before` runs once the working directory is ready and before the first stage — install
 * dependencies, start a database, generate config.
 *
 * `after` runs once the stages are done and **before** the diff is collected, so whatever it
 * writes (a formatter, a codegen step) is part of the change the run proposes. It also runs when a
 * stage failed, with `AGENTIZ_RUN_STATUS=failed`, so it can serve as teardown; its own failure
 * never replaces the original error.
 */
export interface PipelineHooksDef {
  before?: PipelineHookDef;
  after?: PipelineHookDef;
}

/**
 * Scheduling constraints of a pipeline: queue priority and the hours its runs may start in.
 * `activeHours` follows lib/activeHours.ts (IANA timezone, `end < start` = overnight window);
 * only `start-only` enforcement exists today — `pause` needs a worker release and is rejected.
 */
export interface PipelineConstraintsDef {
  priority?: number;
  activeHours?: import('../lib/activeHours').ActiveHoursSchedule;
}

/** Events that may create a new run for a task matching this pipeline. */
export interface PipelineTriggersDef {
  /** Start a run after a person adds a message to the task thread. Defaults to false. */
  humanComment?: boolean;
}

/**
 * The "сложный джейсон" rule specification described by the user: which agent roles run, in what
 * order, what happens on failure, and what the pipeline does once all stages succeed.
 * Tag matching itself is NOT part of this JSON - it lives in PipelineSpec.matchTags/isDefault so
 * it stays queryable and editable without touching the pipeline shape.
 * Validated against schemas/pipeline-spec.schema.json (see PipelineSpecResolver).
 */
export interface PipelineSpecDef {
  stages: PipelineStageDef[];
  finalAction: PipelineFinalActionDef;
  /** Optional, deliberately opt-in automation for this project's pipeline. */
  triggers?: PipelineTriggersDef;
  /** Absent = work against the project's repository, as every pre-existing spec does. */
  source?: PipelineSourceDef;
  /** Scripts run around the stages, in the same directory. Absent = nothing runs, as before. */
  hooks?: PipelineHooksDef;
  /** Queue priority and working-hours windows. Absent = default priority, always startable. */
  constraints?: PipelineConstraintsDef;
  /**
   * Give the run's agent a token for the Agent API (`lib/agentApi/agentApiRouter.ts`): read and
   * write this project's tasks, tags and threads while the run is alive. Absent = no token, as
   * before the field existed. Host runtime only — the worker passes it as environment variables.
   * `"director"` adds the configuration endpoints (roles, pipeline specs, workflows of this
   * project, read-only capacity) behind server-side guards — see lib/agentApi/configGuards.ts.
   */
  agentApi?: boolean | 'director';
  /** Soft amendments: deliver thread remarks to the live run (lib/liveComments.ts). Absent = off. */
  liveComments?: boolean;
}

export interface AgentProjectRepoConfig {
  owner: string;
  repo: string;
  /** Override for self-hosted GitLab/GitHub Enterprise. Defaults to the public API host. */
  baseUrl?: string;
  defaultBranch?: string;
}

export interface AgentProjectTrackerConfig {
  /** Poll interval for GitSyncService; absent/0 = sync only on manual trigger. */
  pollIntervalSec?: number;
  /** Raw filter passed through to GitProvider.listTasks (labels, state, ...). */
  query?: Record<string, unknown>;
}

export interface AgentProjectSecrets {
  token?: string;
}
