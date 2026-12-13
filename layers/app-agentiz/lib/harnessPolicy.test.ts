import { describe, expect, it } from 'vitest';
import {
  assertValidRoleHarnesses,
  chooseStageHarness,
  HarnessPolicyError,
  roleHarnessSupport,
  validateHarnessPolicy,
  type HarnessCapacityView,
  type StageHarnessInput,
} from './harnessPolicy';
import type { HarnessPolicy } from '../types/agentiz';

const CLAUDE = ['env', 'ENABLE_CLAUDEAI_MCP_SERVERS=false', 'npx', '-y', '@agentclientprotocol/claude-agent-acp'];
const CODEX = ['npx', '-y', '@agentclientprotocol/codex-acp'];

const both = roleHarnessSupport({ acpCommand: CLAUDE, harnesses: { codex: { acpCommand: CODEX, model: 'gpt-5.5' } } });
const claudeOnly = roleHarnessSupport({ acpCommand: CLAUDE });

const open: HarnessCapacityView = {
  claude: { gated: false, windows: { '5h': 20, weekly: 60 } },
  codex: { gated: false, windows: { 'codex:primary': 2, 'codex:secondary': 16 } },
};

function input(over: Partial<StageHarnessInput> = {}): StageHarnessInput {
  return {
    stage: { agentRoleKey: 'content', role: 'do' },
    support: both,
    taskTags: [],
    policy: null,
    capacity: open,
    previousHarness: null,
    ...over,
  };
}

const policy = (rest: Partial<HarnessPolicy>): HarnessPolicy => ({ enabled: true, ...rest });

describe('roleHarnessSupport', () => {
  it('knows the legacy harness and the declared variants, legacy first', () => {
    expect(both.legacyKey).toBe('claude');
    expect(both.supported).toEqual(['claude', 'codex']);
    expect(claudeOnly.supported).toEqual(['claude']);
  });

  it('ignores a malformed harnesses block instead of throwing', () => {
    expect(roleHarnessSupport({ acpCommand: CLAUDE, harnesses: 'nope' }).supported).toEqual(['claude']);
    expect(roleHarnessSupport({ acpCommand: CLAUDE, harnesses: { codex: { acpCommand: [] } } }).supported).toEqual(['claude']);
    expect(roleHarnessSupport(null).supported).toEqual([]);
  });
});

describe('selectors, strongest first', () => {
  it('a run override beats the tag, the stage and the policy', () => {
    const decision = chooseStageHarness(input({
      runHarness: 'codex',
      taskTags: ['engine:claude'],
      stage: { agentRoleKey: 'content', role: 'do', harness: 'claude' },
      policy: policy({ default: 'claude' }),
    }));
    expect(decision).toMatchObject({ harness: 'codex', source: 'run' });
  });

  it('an engine: tag beats the stage and the policy', () => {
    const decision = chooseStageHarness(input({
      taskTags: ['role:content', 'Engine:Codex'],
      stage: { agentRoleKey: 'content', role: 'do', harness: 'claude' },
      policy: policy({ default: 'claude' }),
    }));
    expect(decision).toMatchObject({ harness: 'codex', source: 'tag' });
  });

  it('a pinned stage beats the policy; auto leaves it to the policy', () => {
    const pinned = chooseStageHarness(input({ stage: { agentRoleKey: 'content', role: 'do', harness: 'codex' }, policy: policy({ default: 'claude' }) }));
    expect(pinned).toMatchObject({ harness: 'codex', source: 'stage' });
    const auto = chooseStageHarness(input({ stage: { agentRoleKey: 'content', role: 'do', harness: 'auto' }, policy: policy({ default: 'codex' }) }));
    expect(auto).toMatchObject({ harness: 'codex', source: 'policy' });
  });

  it('without a policy the role keeps its own harness — behaviour before the feature', () => {
    expect(chooseStageHarness(input())).toMatchObject({ harness: 'claude', source: 'role' });
    expect(chooseStageHarness(input({ policy: { enabled: false, default: 'codex' } }))).toMatchObject({ harness: 'claude', source: 'role' });
  });

  it('auto with the policy off says so instead of failing', () => {
    const decision = chooseStageHarness(input({ stage: { agentRoleKey: 'content', role: 'do', harness: 'auto' } }));
    expect(decision.harness).toBe('claude');
    expect(decision.reason).toMatch(/политика проекта выключена/);
  });

  it('refuses a requested harness the role cannot run under, naming what it can', () => {
    expect(() => chooseStageHarness(input({ support: claudeOnly, runHarness: 'codex' }))).toThrow(HarnessPolicyError);
    expect(() => chooseStageHarness(input({ support: claudeOnly, taskTags: ['engine:codex'] }))).toThrow(/умеет: claude/);
    expect(() => chooseStageHarness(input({ support: claudeOnly, stage: { agentRoleKey: 'content', role: 'do', harness: 'codex' } }))).toThrow(/role.config.harnesses.codex/);
  });
});

describe('policy rules', () => {
  it('first matching rule wins; when matches role, stage role, tags and verdict', () => {
    const p = policy({
      rules: [
        { when: { roles: ['legal'] }, use: 'claude' },
        { when: { verdict: true }, use: 'claude' },
        { when: { tags: ['light'] }, use: 'codex' },
      ],
      default: 'codex',
    });
    expect(chooseStageHarness(input({ policy: p, stage: { agentRoleKey: 'legal', role: 'do' } })).harness).toBe('claude');
    expect(chooseStageHarness(input({ policy: p, stage: { agentRoleKey: 'content', role: 'review', verdict: true } })).harness).toBe('claude');
    expect(chooseStageHarness(input({ policy: p, taskTags: ['LIGHT'] })).harness).toBe('codex');
    expect(chooseStageHarness(input({ policy: p })).reason).toMatch(/по умолчанию/);
  });

  it('a rule with no when matches everything', () => {
    expect(chooseStageHarness(input({ policy: policy({ rules: [{ use: 'codex' }] }) })).harness).toBe('codex');
  });

  it('prefer walks the list past a gated harness', () => {
    const capacity: HarnessCapacityView = { ...open, claude: { gated: true, windows: {} } };
    const decision = chooseStageHarness(input({ capacity, policy: policy({ default: { prefer: ['claude', 'codex'] } }) }));
    expect(decision).toMatchObject({ harness: 'codex', source: 'policy' });
    expect(decision.reason).toMatch(/claude сейчас недоступен/);
  });

  it('prefer skips a harness whose window is at its cap, and keeps it when the window has headroom', () => {
    const p = policy({ default: { prefer: ['claude', 'codex'] }, limits: { claude: { '5h': 75, weekly: 80 } } });
    const hot: HarnessCapacityView = { ...open, claude: { gated: false, windows: { '5h': 80, weekly: 10 } } };
    expect(chooseStageHarness(input({ capacity: hot, policy: p })).harness).toBe('codex');
    expect(chooseStageHarness(input({ policy: p })).harness).toBe('claude');
  });

  it('a window the subscription never reported is not capped', () => {
    const p = policy({ default: { prefer: ['claude'] }, limits: { claude: { 'never-reported': 10 } } });
    expect(chooseStageHarness(input({ policy: p })).harness).toBe('claude');
  });

  it('balance takes the harness furthest below its caps', () => {
    const p = policy({
      default: { balance: ['claude', 'codex'] },
      limits: { claude: { '5h': 75, weekly: 80 }, codex: { 'codex:primary': 70, 'codex:secondary': 85 } },
    });
    // claude: max(20/75, 60/80) = 0.75; codex: max(2/70, 16/85) = 0.19
    expect(chooseStageHarness(input({ policy: p })).harness).toBe('codex');
    const quiet: HarnessCapacityView = { ...open, claude: { gated: false, windows: { '5h': 5, weekly: 5 } } };
    expect(chooseStageHarness(input({ capacity: quiet, policy: p })).harness).toBe('claude');
  });

  it('differFromPrevious moves a reviewer to the other harness when one is free', () => {
    const p = policy({ default: { prefer: ['claude', 'codex'], differFromPrevious: true } });
    expect(chooseStageHarness(input({ policy: p, previousHarness: 'claude' })).harness).toBe('codex');
    expect(chooseStageHarness(input({ policy: p, previousHarness: 'codex' })).harness).toBe('claude');
    const alone: HarnessCapacityView = { ...open, codex: { gated: true, windows: {} } };
    expect(chooseStageHarness(input({ policy: p, previousHarness: 'claude', capacity: alone })).harness).toBe('claude');
  });

  it('when nobody may take work it picks the first listed so the job waits on a gate rather than failing', () => {
    const capacity: HarnessCapacityView = { claude: { gated: true, windows: {} }, codex: { gated: true, windows: {} } };
    const decision = chooseStageHarness(input({ capacity, policy: policy({ default: { prefer: ['claude', 'codex'] } }) }));
    expect(decision.harness).toBe('claude');
    expect(decision.reason).toMatch(/ждёт claude/);
  });

  it('a harness the capacity view does not know is treated as available', () => {
    expect(chooseStageHarness(input({ capacity: {}, policy: policy({ default: 'codex' }) })).harness).toBe('codex');
  });

  it('a rule naming only harnesses the role cannot run leaves the role on its own', () => {
    const decision = chooseStageHarness(input({ support: claudeOnly, policy: policy({ default: 'codex' }) }));
    expect(decision).toMatchObject({ harness: 'claude', source: 'role' });
    expect(decision.reason).toMatch(/не умеет codex/);
  });

  it('a role that supports only part of the list uses that part', () => {
    const decision = chooseStageHarness(input({ support: claudeOnly, policy: policy({ default: { prefer: ['codex', 'claude'] } }) }));
    expect(decision.harness).toBe('claude');
  });
});

describe('use.variable — one hand-turned switch', () => {
  const switchTo = (value: unknown, over: Partial<StageHarnessInput> = {}) =>
    chooseStageHarness(input({ policy: policy({ default: { variable: 'engine' } }), variables: { engine: value }, ...over }));

  it('follows the variable and says so in the reason', () => {
    expect(switchTo('codex')).toMatchObject({ harness: 'codex', source: 'policy' });
    expect(switchTo('codex').reason).toMatch(/переменная «engine» = codex/);
    expect(switchTo('claude')).toMatchObject({ harness: 'claude', source: 'policy' });
  });

  it('tolerates case and spaces a person types into a text box', () => {
    expect(switchTo('  Codex ').harness).toBe('codex');
  });

  it('an exception rule above it keeps a role where it is, whatever the switch says', () => {
    const pinned = policy({ rules: [{ when: { roles: ['content'] }, use: 'claude' }], default: { variable: 'engine' } });
    expect(chooseStageHarness(input({ policy: pinned, variables: { engine: 'codex' } }))).toMatchObject({ harness: 'claude' });
    expect(chooseStageHarness(input({ policy: pinned, variables: { engine: 'codex' }, stage: { agentRoleKey: 'ads', role: 'do' } }))).toMatchObject({ harness: 'codex' });
  });

  it('a role that cannot run the harness stays on its own and the reason names it', () => {
    const decision = switchTo('codex', { support: claudeOnly });
    expect(decision).toMatchObject({ harness: 'claude', source: 'role' });
    expect(decision.reason).toMatch(/не умеет codex/);
  });

  it.each([
    ['a missing variable', undefined, /не найдена/],
    ['an empty one', '   ', /пуста/],
    ['"auto"', 'auto', /пуста/],
    ['a value that is no harness key', 'Claude Code', /не ключ харнесса/],
    ['a non-text value', 42, /не ключ харнесса|пуста/],
  ])('%s leaves the role on its own harness', (_name, value, message) => {
    const decision = chooseStageHarness(input({ policy: policy({ default: { variable: 'engine' } }), variables: value === undefined ? {} : { engine: value } }));
    expect(decision).toMatchObject({ harness: 'claude', source: 'role' });
    expect(decision.reason).toMatch(message as RegExp);
  });

  it('is overridden by a run parameter, an engine: tag and a pinned stage like any policy', () => {
    expect(switchTo('codex', { runHarness: 'claude' }).harness).toBe('claude');
    expect(switchTo('claude', { taskTags: ['engine:codex'] }).harness).toBe('codex');
  });

  it('an exhausted harness holds the job at its gate rather than silently using the other one', () => {
    const decision = switchTo('codex', { capacity: { ...open, codex: { gated: true, windows: {} } } });
    expect(decision).toMatchObject({ harness: 'codex', source: 'policy' });
    expect(decision.reason).toMatch(/ждёт codex/);
  });

  it('validates: exclusive with prefer/balance, key shaped like a variable', () => {
    expect(validateHarnessPolicy({ enabled: true, default: { variable: 'engine' } }).default).toEqual({ variable: 'engine' });
    expect(() => validateHarnessPolicy({ enabled: true, default: { variable: 'engine', prefer: ['codex'] } })).toThrow(/not prefer and variable/);
    expect(() => validateHarnessPolicy({ enabled: true, default: { variable: '1 engine' } })).toThrow(/key of a workflow variable/);
    expect(() => validateHarnessPolicy({ enabled: true, default: { variable: 7 } })).toThrow(/key of a workflow variable/);
  });
});

describe('validateHarnessPolicy', () => {
  it('accepts the documented shape and the string shorthand', () => {
    const valid = validateHarnessPolicy({
      enabled: true,
      rules: [{ when: { roles: ['director'], verdict: false }, use: 'claude', note: 'директор — Claude' }],
      default: { balance: ['claude', 'codex'], differFromPrevious: true },
      limits: { claude: { '5h': 75 }, codex: { 'codex:primary': 70 } },
    });
    expect(valid.rules).toHaveLength(1);
    expect(valid.default).toEqual({ balance: ['claude', 'codex'], differFromPrevious: true });
  });

  it.each([
    [{}, /enabled/],
    [{ enabled: true, ruless: [] }, /unknown field/],
    [{ enabled: true, rules: [{ use: { prefr: ['x'] } }] }, /unknown field/],
    [{ enabled: true, rules: [{ use: { prefer: ['a'], balance: ['b'] } }] }, /not prefer and balance/],
    [{ enabled: true, rules: [{ when: { tagz: ['a'] }, use: 'claude' }] }, /unknown field/],
    [{ enabled: true, rules: [{ use: 'Claude Code' }] }, /not a harness key/],
    [{ enabled: true, default: { prefer: ['auto'] } }, /not a harness key/],
    [{ enabled: true, limits: { claude: { '5h': 150 } } }, /\(0, 100\]/],
    [{ enabled: true, limits: { claude: 'x' } }, /must be an object/],
  ])('rejects %j', (value, message) => {
    expect(() => validateHarnessPolicy(value)).toThrow(message as RegExp);
  });
});

describe('assertValidRoleHarnesses', () => {
  it('accepts a codex variant that really launches codex', () => {
    expect(() => assertValidRoleHarnesses({ acpCommand: CLAUDE, harnesses: { codex: { acpCommand: CODEX, model: 'gpt-5.5', reasoningLevel: 'high' } } })).not.toThrow();
    expect(() => assertValidRoleHarnesses({ acpCommand: CLAUDE })).not.toThrow();
  });

  it('refuses a variant whose command belongs to another harness — capacity is gated by that key', () => {
    expect(() => assertValidRoleHarnesses({ harnesses: { codex: { acpCommand: CLAUDE } } })).toThrow(/launches harness "claude", not "codex"/);
  });

  it.each([
    [{ harnesses: [] }, /must be an object/],
    [{ harnesses: { auto: { acpCommand: CODEX } } }, /not "auto"/],
    [{ harnesses: { Codex: { acpCommand: CODEX } } }, /lower-case/],
    [{ harnesses: { codex: { acpCommand: [] } } }, /non-empty array/],
    [{ harnesses: { codex: { acpCommand: CODEX, mdoel: 'x' } } }, /unknown field/],
    [{ harnesses: { codex: { acpCommand: CODEX, reasoningLevel: 'ultra' } } }, /reasoningLevel/],
  ])('rejects %j', (config, message) => {
    expect(() => assertValidRoleHarnesses(config)).toThrow(message as RegExp);
  });
});
