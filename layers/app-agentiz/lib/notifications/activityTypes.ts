/**
 * The catalogue of activity types — the single source every other piece derives from.
 *
 * Same principle as `lib/hookEnv.ts`: the dispatcher validates against it, the policy slot's JSON
 * schema is generated from it, the built-in delivery defaults live on it and the admin/mobile UIs
 * read it for hints. Adding a type anywhere else silently splits those consumers apart, so don't:
 * a new event gets one entry here and nothing more.
 *
 * `kind` is denormalized onto every AgentActivity row for selects; `defaults` is the built-in
 * delivery policy that applies when no scope of AGENTIZ_NOTIFY_POLICY says otherwise
 * (see policySettings.ts). `push: 'silent'` means "deliver, but do not wake anyone": normal
 * priority, Android low-importance channel, no sound.
 */

export type ActivityKind = 'action_required' | 'info';
export type ActivityPushMode = 'on' | 'silent' | 'off';
export type ActivityDashboardMode = 'on' | 'off';
/**
 * Whom an event belongs to. `project` (the default, and every type before `server.updated`) is
 * news for the people of one project. `installation` is news about the deployment itself — it has
 * no project, so its feed row carries `projectId: null` and it is addressed to Adminizer
 * administrators only (`ActivityService.recordInstallation`). The dispatcher refuses to record a
 * type through the wrong door: a project event with no project would silently reach the admins, and
 * an installation event pinned to a project would reach that project's members.
 */
export type ActivityScope = 'project' | 'installation';

export interface ActivityChannelPolicy {
  push: ActivityPushMode;
  dashboard: ActivityDashboardMode;
}

export interface ActivityTypeDef {
  type: string;
  kind: ActivityKind;
  /** Built-in delivery defaults — the last resort of the policy resolution chain. */
  defaults: ActivityChannelPolicy;
  /** Android notification channel a `push: on` delivery goes to (silent always goes to results). */
  androidChannel: string;
  /** One line for settings UIs; user-facing, hence Russian like the rest of the panel. */
  label: string;
  /**
   * The chip an actionable row is marked with, two or three words at most — the inbox card has one
   * line for it next to the task's name. Lives here rather than in the clients so a phone, the
   * panel and a future channel spell the same event the same way.
   */
  badge: string;
  /** The marker a push opens its title with — what kind of event it is, readable before a word. */
  emoji: string;
  /**
   * The row's `title` carries the news itself («owner/repo: 3 коммита в main», a workflow's own
   * headline) rather than a fixed phrase for the type, so a push teaser must keep it.
   */
  titleIsContent?: boolean;
  /** Absent = `project`. */
  scope?: ActivityScope;
}

/** Android channels, referenced here and registered by the mobile client. */
export const ANDROID_CHANNEL_INTERACTIONS = 'agentiz-interactions';
export const ANDROID_CHANNEL_ACTIONS = 'agentiz-actions';
export const ANDROID_CHANNEL_FAILURES = 'agentiz-failures';
export const ANDROID_CHANNEL_RESULTS = 'agentiz-results';

/**
 * Push defaults follow one rule: a push is for something a person has to DO or that broke —
 * a question, a review, a failed run or push, a PR, a decision. The routine bookkeeping of agents
 * at work (`run.succeeded`, `proposal.pushed`, `approval.decided`, the hourly machine-task digest)
 * is `off` for push and stays in the feed and the panel; a project turns one back on in its own
 * «Уведомления» settings (the `projects[<id>]` scope of the policy).
 */
const DEFS: ActivityTypeDef[] = [
  {
    type: 'interaction.created',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_INTERACTIONS,
    label: 'Агент задал вопрос',
    badge: 'вопрос',
    emoji: '❓',
  },
  {
    type: 'proposal.waiting_review',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Изменения ждут ревью',
    badge: 'ревью',
    emoji: '👀',
  },
  {
    type: 'proposal.push_failed',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Push изменений не удался',
    badge: 'push не прошёл',
    emoji: '⚠️',
  },
  {
    type: 'proposal.reset_failed',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Сброс воркспейса не удался',
    badge: 'сброс не прошёл',
    emoji: '⚠️',
  },
  {
    /**
     * The machine an agent runs on has lost its authorization (Claude logged out, an OAuth token
     * past renewal) and every stage of that harness is parked until a person logs in again — see
     * `HarnessAuthState`. `action_required` and `push: on` because it is the one blocker nobody
     * inside Agentiz can clear: the fix is a browser on the worker machine, and until it happens
     * the queue just silently stops moving.
     *
     * One row per parked run rather than one per broken machine: an activity belongs to a
     * project, and what a person actually needs to hear is that *their* task is not running.
     */
    type: 'harness.auth_required',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Нужен повторный вход в harness на воркере',
    badge: 'нужен вход',
    emoji: '🔐',
  },
  {
    type: 'run.held_for_approval',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Изменения удержаны до одобрения',
    badge: 'ждёт одобрения',
    emoji: '✋',
  },
  {
    /**
     * A person has to accept (or send back) the work itself — the human gate of a workflow, see
     * `.ai-notes/human-in-the-loop-workflow-plan.md` §7. Distinct from `run.held_for_approval`,
     * which is about a *diff* waiting to be committed: this one is about the feature being right,
     * and it is addressed to whoever carries `agentiz-approval-decide` in the project rather than
     * to everybody in it.
     */
    type: 'approval.requested',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Требуется решение человека',
    badge: 'решение',
    emoji: '🙋',
    titleIsContent: true,
  },
  {
    /** The decision itself, as news for everybody who was not the one who made it. */
    type: 'approval.decided',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Решение по приёмке принято',
    badge: 'решено',
    emoji: '☑️',
    titleIsContent: true,
  },
  {
    type: 'pr.opened',
    kind: 'action_required',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Открыт pull request',
    badge: 'pull request',
    emoji: '🔀',
  },
  {
    type: 'run.failed',
    kind: 'info',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_FAILURES,
    label: 'Запуск завершился с ошибкой',
    badge: 'ошибка',
    emoji: '❌',
  },
  {
    type: 'run.succeeded',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Запуск завершился успешно',
    badge: 'готово',
    emoji: '✅',
  },
  {
    type: 'proposal.pushed',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Изменения закоммичены и запушены',
    badge: 'запушено',
    emoji: '📤',
  },
  {
    /**
     * A repository fact, journalled for the same reason every other event is: without a feed row
     * "в репозитории запушили, а флоу не стартовал" has no evidence on either side. Push is `off`
     * by default for all three repository facts, and `silent` is not a softer version of that:
     * it only drops the sound — iOS still files a card in Notification Center and Android still
     * puts one in the shade. One merge of a repository that tags its image four ways is a push, a
     * CI run and four packages, six cards for a routine nobody asked about. A person who wants
     * to hear about one of these puts `agentiz.notify` after a trigger that filtered down to it
     * («вышел next»), or raises the type in the policy.
     */
    type: 'repository.pushed',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'В репозиторий пришли коммиты',
    badge: 'коммиты',
    emoji: '📦',
    titleIsContent: true,
  },
  {
    /**
     * One type for every outcome, not one per conclusion: the catalogue is what the policy schema
     * and the UI hints are generated from, and it must not grow a row per CI verdict. *Which*
     * outcome it was is in the row's own title and `data.conclusion`.
     */
    type: 'repository.ci_run',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Завершился CI-прогон',
    badge: 'CI',
    emoji: '🧪',
    titleIsContent: true,
  },
  {
    /**
     * One type for every package ecosystem and both actions (`published`/`updated`), same rule as
     * the CI one above: *what* was published is in the row's title and `data.tag`/`data.digest`.
     * GitHub sends one delivery per tag, so a single build arrives as several of these.
     */
    type: 'repository.package',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Опубликован пакет репозитория',
    badge: 'пакет',
    emoji: '📦',
    titleIsContent: true,
  },
  {
    /**
     * What a graph's `agentiz.notify` node says — the one event whose text is written by a person
     * rather than by Agentiz. Push is `on` by default, unlike the repository facts above, because
     * this one is never routine: somebody put the node in the graph after a trigger that already
     * filtered down to the case they care about («вышел next», not «что-то опубликовали»). The
     * actions channel, not the results one: on Android the results channel is low-importance, so
     * an `on` push there would arrive without a sound — the opposite of what the node was put for.
     */
    type: 'workflow.notify',
    kind: 'info',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Уведомление из воркфлоу',
    badge: 'воркфлоу',
    emoji: '🔔',
    titleIsContent: true,
  },
  {
    /**
     * One summary instead of a card per event: the routine events of tasks a machine made (an
     * agent through the Agent API, a workflow node) go to the feed only, and once an hour this
     * says how many there were (`lib/notifications/machineTasks.ts`). `silent` — a card without a
     * sound: it is a report, not a request, and it would otherwise ring every hour of the night.
     */
    type: 'digest.machine_tasks',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Сводка за час по задачам агентов',
    badge: 'сводка',
    emoji: '🗒️',
    titleIsContent: true,
  },
  {
    type: 'run.cancelled',
    kind: 'info',
    defaults: { push: 'off', dashboard: 'off' },
    androidChannel: ANDROID_CHANNEL_RESULTS,
    label: 'Запуск отменён',
    badge: 'отменён',
    emoji: '⏹️',
  },
  {
    /**
     * The server came up on a build it had not run before (`lib/serverVersion.ts`). The first
     * installation-scoped type: it belongs to no project and reaches administrators only, because
     * a deploy is the operator's business, not the business of everybody who has a task somewhere.
     * Push is `on` on the actions channel for the same reason as `workflow.notify` — a deploy is
     * rare enough to be worth hearing, and on Android the results channel would deliver it without
     * a sound; an administrator who disagrees lowers it in the policy's `defaults`, the only scope
     * an event without a project resolves through.
     */
    type: 'server.updated',
    kind: 'info',
    defaults: { push: 'on', dashboard: 'on' },
    androidChannel: ANDROID_CHANNEL_ACTIONS,
    label: 'Вышла новая версия сервера (только администраторам)',
    badge: 'новая версия',
    emoji: '🆕',
    scope: 'installation',
  },
];

export type ActivityType = typeof DEFS[number]['type'];

const BY_TYPE: ReadonlyMap<string, ActivityTypeDef> = new Map(DEFS.map((def) => [def.type, def]));

export function activityTypes(): readonly ActivityTypeDef[] {
  return DEFS;
}

export function isActivityType(type: string): boolean {
  return BY_TYPE.has(type);
}

/** The definition, or a throw — an unknown type is a programming error, not an input to tolerate. */
export function activityTypeDef(type: string): ActivityTypeDef {
  const def = BY_TYPE.get(type);
  if (!def) throw new Error(`Unknown activity type "${type}" — add it to lib/notifications/activityTypes.ts first`);
  return def;
}

export function activityScope(type: string): ActivityScope {
  return activityTypeDef(type).scope ?? 'project';
}

/** Built-in delivery defaults per type — the tail of every policy resolution. */
export function builtinActivityDefaults(): Record<string, ActivityChannelPolicy> {
  return Object.fromEntries(DEFS.map((def) => [def.type, { ...def.defaults }]));
}
