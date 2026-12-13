/**
 * Which harness (Claude Code, Codex, …) runs one stage — the pure half.
 *
 * A role declares the harnesses it can run under (`config.harnesses`, or just its own
 * `config.acpCommand`). Something then has to say which one a given stage uses *now*. That choice
 * has four sources, strongest first, and this file is the only place that orders them:
 *
 *   1. the launch            `AgentRunExecutorOverride.harness`     (a person chose it for this run)
 *   2. the task              tag `engine:<key>`                     (pinned where the work is filed)
 *   3. the stage             `spec.stages[].harness`                (pinned in the pipeline)
 *   4. the project's policy  `AgentProject.harnessPolicy`           (rules over role/tags/capacity)
 *   5. the role itself       `config.acpCommand`                    (what every run did before)
 *
 * Nothing here reads the database or the clock: capacity arrives as a plain view, so the whole
 * decision is a function of its arguments and is tested as one (`harnessPolicy.test.ts`). The loader
 * that builds the view and applies the result to a run snapshot is `services/HarnessPolicyService.ts`.
 */
import type {
  AgentReasoningLevel,
  HarnessChoice,
  HarnessPolicy,
  HarnessPolicyRule,
  HarnessRuleWhen,
  RoleHarnessVariant,
  RoleHarnesses,
} from '../types/agentiz';
import { harnessKeyForStage } from './harness';

export const AUTO_HARNESS = 'auto';
export const ENGINE_TAG_PREFIX = 'engine:';
/** A harness key is a lower-case token: it ends up in tags, URLs and capacity bindings. */
export const HARNESS_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** Workflow variable keys (`lib/workflow/variables.ts`): what `use.variable` may name. */
const VARIABLE_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const REASONING_LEVELS: AgentReasoningLevel[] = ['low', 'medium', 'high', 'xhigh'];

export class HarnessPolicyError extends Error {}

// ---------------------------------------------------------------------------------------------
// What the roles can do
// ---------------------------------------------------------------------------------------------

export interface RoleHarnessSupport {
  /** The harness `config.acpCommand` launches — what the role ran under before this feature. */
  legacyKey: string | null;
  variants: RoleHarnesses;
  /** Every harness the role can be launched under, legacy first. */
  supported: string[];
}

/** Reads a role's `config` the forgiving way: a malformed `harnesses` is ignored, never thrown on. */
export function roleHarnessSupport(config: Record<string, unknown> | null | undefined): RoleHarnessSupport {
  const legacyKey = harnessKeyForStage({ kind: 'openhands-acp', config: { acpCommand: config?.acpCommand } });
  const raw = config?.harnesses;
  const variants: RoleHarnesses = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const variant = value as Partial<RoleHarnessVariant> | null;
      if (variant && Array.isArray(variant.acpCommand) && variant.acpCommand.length) {
        variants[key] = variant as RoleHarnessVariant;
      }
    }
  }
  const supported = [...new Set([...(legacyKey ? [legacyKey] : []), ...Object.keys(variants)])];
  return { legacyKey, variants, supported };
}

/**
 * Save-time check of `config.harnesses`. The one rule that is not obvious: a variant's command must
 * resolve to *its own key*. Capacity gating, subscriptions and usage samples are all scoped by the
 * key derived from the command, so a `codex` entry that actually launches Claude would be gated by
 * the wrong subscription — and nothing would say so.
 */
export function assertValidRoleHarnesses(config: Record<string, unknown> | null | undefined): void {
  const raw = config?.harnesses;
  if (raw === undefined || raw === null) return;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HarnessPolicyError('config.harnesses must be an object: { "<harness>": { acpCommand, model?, reasoningLevel? } }');
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!HARNESS_KEY_PATTERN.test(key) || key === AUTO_HARNESS) {
      throw new HarnessPolicyError(`config.harnesses key "${key}" must be a lower-case token (a-z, 0-9, _ -) and not "${AUTO_HARNESS}"`);
    }
    const variant = value as Record<string, unknown> | null;
    if (!variant || typeof variant !== 'object' || Array.isArray(variant)) {
      throw new HarnessPolicyError(`config.harnesses.${key} must be an object`);
    }
    const unknown = Object.keys(variant).filter((name) => !['acpCommand', 'model', 'reasoningLevel'].includes(name));
    if (unknown.length) throw new HarnessPolicyError(`config.harnesses.${key} has unknown field(s): ${unknown.join(', ')}`);
    const command = variant.acpCommand;
    if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === 'string' && part.trim())) {
      throw new HarnessPolicyError(`config.harnesses.${key}.acpCommand must be a non-empty array of non-empty strings`);
    }
    const derived = harnessKeyForStage({ kind: 'openhands-acp', config: { acpCommand: command } });
    if (derived !== key) {
      throw new HarnessPolicyError(`config.harnesses.${key}.acpCommand launches harness "${derived ?? 'unknown'}", not "${key}" — capacity is gated by the command's own key, so the two must agree`);
    }
    if (variant.model !== undefined && (typeof variant.model !== 'string' || !variant.model.trim())) {
      throw new HarnessPolicyError(`config.harnesses.${key}.model must be a non-empty string`);
    }
    if (variant.reasoningLevel !== undefined && !REASONING_LEVELS.includes(variant.reasoningLevel as AgentReasoningLevel)) {
      throw new HarnessPolicyError(`config.harnesses.${key}.reasoningLevel must be one of ${REASONING_LEVELS.join(', ')}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The policy document
// ---------------------------------------------------------------------------------------------

function strings(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || !value.length || !value.every((item) => typeof item === 'string' && item.trim())) {
    throw new HarnessPolicyError(`${where} must be a non-empty array of non-empty strings`);
  }
  return value.map((item: string) => item.trim());
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], where: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) throw new HarnessPolicyError(`${where} has unknown field(s): ${extra.join(', ')} (allowed: ${allowed.join(', ')})`);
}

function harnessKeys(value: unknown, where: string): string[] {
  const keys = strings(value, where);
  for (const key of keys) {
    if (!HARNESS_KEY_PATTERN.test(key) || key === AUTO_HARNESS) throw new HarnessPolicyError(`${where}: "${key}" is not a harness key`);
  }
  return keys;
}

/** `"codex"` or `{ prefer | balance | variable, differFromPrevious }` → the object form. Throws on anything else. */
export function normalizeChoice(value: unknown, where: string): HarnessChoice {
  if (typeof value === 'string') {
    harnessKeys([value], where);
    return { prefer: [value.trim()] };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HarnessPolicyError(`${where} must be a harness key or { prefer | balance | variable, differFromPrevious }`);
  }
  const choice = value as Record<string, unknown>;
  onlyKeys(choice, ['prefer', 'balance', 'variable', 'differFromPrevious'], where);
  const given = ['prefer', 'balance', 'variable'].filter((name) => choice[name] !== undefined);
  if (given.length > 1) {
    throw new HarnessPolicyError(`${where}: give one of "prefer" (first that may take work), "balance" (the one with most room) or "variable" (what a workflow variable says), not ${given.join(' and ')}`);
  }
  if (!given.length) {
    throw new HarnessPolicyError(`${where} needs "prefer", "balance" or "variable"`);
  }
  if (choice.variable !== undefined && (typeof choice.variable !== 'string' || !VARIABLE_KEY_PATTERN.test(choice.variable.trim()))) {
    throw new HarnessPolicyError(`${where}.variable must be the key of a workflow variable (letters, digits, _; starts with a letter)`);
  }
  if (choice.differFromPrevious !== undefined && typeof choice.differFromPrevious !== 'boolean') {
    throw new HarnessPolicyError(`${where}.differFromPrevious must be true or false`);
  }
  return {
    ...(choice.prefer !== undefined ? { prefer: harnessKeys(choice.prefer, `${where}.prefer`) } : {}),
    ...(choice.balance !== undefined ? { balance: harnessKeys(choice.balance, `${where}.balance`) } : {}),
    ...(choice.variable !== undefined ? { variable: (choice.variable as string).trim() } : {}),
    ...(choice.differFromPrevious !== undefined ? { differFromPrevious: choice.differFromPrevious as boolean } : {}),
  };
}

function validateWhen(value: unknown, where: string): HarnessRuleWhen {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HarnessPolicyError(`${where} must be an object`);
  const when = value as Record<string, unknown>;
  onlyKeys(when, ['roles', 'tags', 'stageRoles', 'verdict'], where);
  if (when.verdict !== undefined && typeof when.verdict !== 'boolean') throw new HarnessPolicyError(`${where}.verdict must be true or false`);
  return {
    ...(when.roles !== undefined ? { roles: strings(when.roles, `${where}.roles`) } : {}),
    ...(when.tags !== undefined ? { tags: strings(when.tags, `${where}.tags`) } : {}),
    ...(when.stageRoles !== undefined ? { stageRoles: strings(when.stageRoles, `${where}.stageRoles`) } : {}),
    ...(when.verdict !== undefined ? { verdict: when.verdict as boolean } : {}),
  };
}

/**
 * Save-time check of `AgentProject.harnessPolicy`. Strict about unknown fields on purpose: a
 * misspelt `prefr` would otherwise be a rule that silently chooses nothing.
 */
export function validateHarnessPolicy(value: unknown): HarnessPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HarnessPolicyError('harnessPolicy must be an object');
  const policy = value as Record<string, unknown>;
  onlyKeys(policy, ['enabled', 'rules', 'default', 'limits'], 'harnessPolicy');
  if (typeof policy.enabled !== 'boolean') throw new HarnessPolicyError('harnessPolicy.enabled must be true or false');
  const out: HarnessPolicy = { enabled: policy.enabled };
  if (policy.rules !== undefined) {
    if (!Array.isArray(policy.rules)) throw new HarnessPolicyError('harnessPolicy.rules must be an array');
    out.rules = policy.rules.map((raw, index): HarnessPolicyRule => {
      const where = `harnessPolicy.rules[${index}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HarnessPolicyError(`${where} must be an object`);
      const rule = raw as Record<string, unknown>;
      onlyKeys(rule, ['when', 'use', 'note'], where);
      if (rule.use === undefined) throw new HarnessPolicyError(`${where}.use is required`);
      if (rule.note !== undefined && typeof rule.note !== 'string') throw new HarnessPolicyError(`${where}.note must be a string`);
      return {
        ...(rule.when !== undefined ? { when: validateWhen(rule.when, `${where}.when`) } : {}),
        use: typeof rule.use === 'string' ? rule.use.trim() : normalizeChoice(rule.use, `${where}.use`),
        ...(typeof rule.note === 'string' ? { note: rule.note } : {}),
      };
    });
    out.rules.forEach((rule, index) => { if (typeof rule.use === 'string') normalizeChoice(rule.use, `harnessPolicy.rules[${index}].use`); });
  }
  if (policy.default !== undefined) {
    normalizeChoice(policy.default, 'harnessPolicy.default');
    out.default = typeof policy.default === 'string' ? policy.default.trim() : normalizeChoice(policy.default, 'harnessPolicy.default');
  }
  if (policy.limits !== undefined) {
    if (!policy.limits || typeof policy.limits !== 'object' || Array.isArray(policy.limits)) {
      throw new HarnessPolicyError('harnessPolicy.limits must be an object: { "<harness>": { "<window key>": percent } }');
    }
    out.limits = {};
    for (const [harness, windows] of Object.entries(policy.limits as Record<string, unknown>)) {
      if (!HARNESS_KEY_PATTERN.test(harness)) throw new HarnessPolicyError(`harnessPolicy.limits: "${harness}" is not a harness key`);
      if (!windows || typeof windows !== 'object' || Array.isArray(windows)) {
        throw new HarnessPolicyError(`harnessPolicy.limits.${harness} must be an object: { "<window key>": percent }`);
      }
      out.limits[harness] = {};
      for (const [window, percent] of Object.entries(windows as Record<string, unknown>)) {
        if (typeof percent !== 'number' || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
          throw new HarnessPolicyError(`harnessPolicy.limits.${harness}["${window}"] must be a number in (0, 100]`);
        }
        out.limits[harness][window] = percent;
      }
    }
  }
  return out;
}

/** A stored value is accepted as a document or as the string a generic JSON editor sends. */
export function coerceHarnessPolicy(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new HarnessPolicyError('harnessPolicy is not valid JSON');
  }
}

// ---------------------------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------------------------

/** What the loader knows about one harness right now. A harness the view does not list is unknown, not blocked. */
export interface HarnessCapacityEntry {
  /** Exhausted, switched off or needing a login on every machine that could run the job. */
  gated: boolean;
  /** Used percent by window key, with windows that have already reset counted as 0. */
  windows: Record<string, number>;
}
export type HarnessCapacityView = Record<string, HarnessCapacityEntry>;

export type HarnessSource = 'run' | 'tag' | 'stage' | 'policy' | 'role';

export interface StageHarnessInput {
  stage: { agentRoleKey: string; role: string; verdict?: boolean; harness?: string };
  support: RoleHarnessSupport;
  taskTags: string[];
  /** `AgentRunExecutorOverride.harness`. */
  runHarness?: string | null;
  policy: HarnessPolicy | null;
  capacity: HarnessCapacityView;
  /** The harness the previous stage of this run got, for `differFromPrevious`. */
  previousHarness: string | null;
  /** The project's workflow variables by key (text/number/boolean values) — what `use.variable` reads. */
  variables?: Record<string, unknown>;
}

export interface HarnessDecision {
  harness: string | null;
  source: HarnessSource;
  /** One line for the run log — says which selector won and, for a policy, which rule and why. */
  reason: string;
  /** The harnesses the role could have run under — shown beside the decision. */
  supported: string[];
}

function matches(when: HarnessRuleWhen | undefined, input: StageHarnessInput): boolean {
  if (!when) return true;
  if (when.roles && !when.roles.includes(input.stage.agentRoleKey)) return false;
  if (when.stageRoles && !when.stageRoles.includes(input.stage.role)) return false;
  if (when.verdict !== undefined && Boolean(input.stage.verdict) !== when.verdict) return false;
  if (when.tags) {
    const have = new Set(input.taskTags.map((tag) => tag.toLowerCase()));
    if (!when.tags.some((tag) => have.has(tag.toLowerCase()))) return false;
  }
  return true;
}

function withinLimits(harness: string, policy: HarnessPolicy, capacity: HarnessCapacityView): boolean {
  const caps = policy.limits?.[harness];
  const used = capacity[harness]?.windows;
  if (!caps || !used) return true;
  return Object.entries(caps).every(([window, cap]) => used[window] === undefined || used[window] < cap);
}

/** How full the harness is relative to its caps (0 = empty); an uncapped window counts against 100. */
function load(harness: string, policy: HarnessPolicy, capacity: HarnessCapacityView): number {
  const used = capacity[harness]?.windows ?? {};
  const caps = policy.limits?.[harness] ?? {};
  const ratios = Object.entries(used).map(([window, percent]) => percent / (caps[window] ?? 100));
  return ratios.length ? Math.max(...ratios) : 0;
}

/**
 * `use.variable`: the harness is the variable's current text. The value is read per stage at queue
 * time, so flipping it affects the next run that gets queued and never one already in flight.
 * Anything that is not a usable key leaves the role on its own harness, said plainly in the reason —
 * a typo in the knob must not stop work, but it must not pass unnoticed either.
 */
function fromVariable(choice: HarnessChoice, input: StageHarnessInput, label: string): HarnessDecision {
  const name = choice.variable as string;
  const { supported } = input.support;
  const own = input.support.legacyKey ?? supported[0] ?? null;
  const raw = input.variables?.[name];
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const tag = `${label}, переменная «${name}»`;
  if (raw === undefined) {
    return { harness: own, source: 'role', supported, reason: `${tag} не найдена в проекте — остаётся харнесс роли` };
  }
  if (!value || value === AUTO_HARNESS) {
    return { harness: own, source: 'role', supported, reason: `${tag} пуста — остаётся харнесс роли` };
  }
  if (!HARNESS_KEY_PATTERN.test(value)) {
    return { harness: own, source: 'role', supported, reason: `${tag} = ${JSON.stringify(raw)} — это не ключ харнесса, остаётся харнесс роли` };
  }
  return fromChoice({ prefer: [value], ...(choice.differFromPrevious !== undefined ? { differFromPrevious: choice.differFromPrevious } : {}) }, input, `${tag} = ${value}`);
}

function fromChoice(raw: string | HarnessChoice, input: StageHarnessInput, label: string): HarnessDecision {
  const choice = normalizeChoice(raw, label);
  if (choice.variable) return fromVariable(choice, input, label);
  const policy = input.policy as HarnessPolicy;
  const { supported } = input.support;
  const listed = (choice.balance ?? choice.prefer ?? supported);
  const candidates = listed.filter((key) => supported.includes(key));
  if (!candidates.length) {
    return { harness: input.support.legacyKey ?? supported[0] ?? null, source: 'role', supported, reason: `${label}: роль «${input.stage.agentRoleKey}» не умеет ${listed.join(' / ')} (умеет: ${supported.join(', ') || '—'}) — остаётся её харнесс` };
  }
  let eligible = candidates.filter((key) => !input.capacity[key]?.gated && withinLimits(key, policy, input.capacity));
  const blocked = candidates.filter((key) => !eligible.includes(key));
  if (choice.differFromPrevious && input.previousHarness) {
    const others = eligible.filter((key) => key !== input.previousHarness);
    if (others.length) eligible = others;
  }
  if (!eligible.length) {
    // Nobody may take work right now. Pick the first listed so the job queues behind that harness's
    // gate — it will wait for the window to reset rather than fail, which is what a gate already does.
    return { harness: candidates[0], source: 'policy', supported, reason: `${label}: ${candidates.join(' и ')} сейчас на паузе или у потолка — ждёт ${candidates[0]}` };
  }
  const chosen = choice.balance
    ? [...eligible].sort((a, b) => load(a, policy, input.capacity) - load(b, policy, input.capacity))[0]
    : eligible[0];
  const why = choice.balance
    ? `меньше всего загружен (${eligible.map((key) => `${key} ${Math.round(load(key, policy, input.capacity) * 100)}%`).join(', ')})`
    : blocked.length ? `${blocked.join(', ')} сейчас недоступен` : 'первый по списку';
  return { harness: chosen, source: 'policy', supported, reason: `${label}: ${chosen} — ${why}` };
}

/**
 * Picks the harness for one stage. Throws `HarnessPolicyError` only when somebody *asked* for a
 * harness the role cannot be launched under (a run override, an `engine:` tag, `stage.harness`):
 * silently running something else would hide that the request did nothing.
 */
export function chooseStageHarness(input: StageHarnessInput): HarnessDecision {
  const { supported } = input.support;
  const role = input.stage.agentRoleKey;
  const explicit = (key: string, source: HarnessSource, from: string): HarnessDecision => {
    if (!supported.includes(key)) {
      throw new HarnessPolicyError(`${from} просит харнесс «${key}», а роль «${role}» умеет: ${supported.join(', ') || 'ничего (нет config.acpCommand)'}. Добавьте вариант в role.config.harnesses.${key}`);
    }
    return { harness: key, source, supported, reason: `${from}` };
  };

  const runHarness = input.runHarness?.trim().toLowerCase();
  if (runHarness) return explicit(runHarness, 'run', 'запуск (параметр harness)');

  const tag = input.taskTags.map((item) => item.trim().toLowerCase()).find((item) => item.startsWith(ENGINE_TAG_PREFIX) && item.length > ENGINE_TAG_PREFIX.length);
  if (tag) return explicit(tag.slice(ENGINE_TAG_PREFIX.length), 'tag', `тег ${tag}`);

  const stageHarness = input.stage.harness?.trim().toLowerCase();
  if (stageHarness && stageHarness !== AUTO_HARNESS) return explicit(stageHarness, 'stage', `этап (stage.harness)`);

  const policy = input.policy;
  if (policy?.enabled) {
    const rules = policy.rules ?? [];
    for (let index = 0; index < rules.length; index += 1) {
      if (matches(rules[index].when, input)) {
        const note = rules[index].note ? ` (${rules[index].note})` : '';
        return fromChoice(rules[index].use, input, `правило ${index + 1}${note}`);
      }
    }
    if (policy.default !== undefined) return fromChoice(policy.default, input, 'политика по умолчанию');
  }

  const own = input.support.legacyKey ?? supported[0] ?? null;
  const why = stageHarness === AUTO_HARNESS && !policy?.enabled
    ? 'этап просит auto, но политика проекта выключена — харнесс роли'
    : 'харнесс роли';
  return { harness: own, source: 'role', supported, reason: why };
}
