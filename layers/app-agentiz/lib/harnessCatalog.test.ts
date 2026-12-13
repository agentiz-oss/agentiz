import { describe, expect, it } from 'vitest';
import { describeRunOverride, harnessKeyForCommand, harnessProfile, normalizeRunOverride, RunOverrideError } from './harnessCatalog';

describe('normalizeRunOverride', () => {
  it('treats an empty body as "run the pipeline as configured"', () => {
    expect(normalizeRunOverride({})).toBeNull();
    expect(normalizeRunOverride({ model: '  ' })).toBeNull();
    expect(normalizeRunOverride(null)).toBeNull();
  });

  it('keeps a model choice without pinning a worker', () => {
    expect(normalizeRunOverride({ model: 'sonnet' })).toEqual({ model: 'sonnet' });
  });

  it('refuses half an executor choice', () => {
    expect(() => normalizeRunOverride({ workerId: 'w1' })).toThrow(RunOverrideError);
    expect(() => normalizeRunOverride({ executorKey: 'codex' })).toThrow(RunOverrideError);
  });

  it('refuses a level outside the shared vocabulary', () => {
    expect(() => normalizeRunOverride({ reasoningLevel: 'ultra' })).toThrow(RunOverrideError);
    expect(normalizeRunOverride({ reasoningLevel: 'xhigh' })).toEqual({ reasoningLevel: 'xhigh' });
  });

  it('carries all three choices at once', () => {
    expect(normalizeRunOverride({ workerId: 'w1', executorKey: 'codex', model: 'gpt-5.5', reasoningLevel: 'high' }))
      .toEqual({ workerId: 'w1', executorKey: 'codex', model: 'gpt-5.5', reasoningLevel: 'high' });
  });
});

describe('normalizeRunOverride: harness', () => {
  it('keeps a harness choice without pinning a worker, lower-cased', () => {
    expect(normalizeRunOverride({ harness: ' Codex ' })).toEqual({ harness: 'codex' });
    expect(normalizeRunOverride({ harness: 'codex', model: 'gpt-5.5' })).toEqual({ harness: 'codex', model: 'gpt-5.5' });
  });

  it('refuses a harness that is not a key, and a harness together with an executor', () => {
    expect(() => normalizeRunOverride({ harness: 'Claude Code' })).toThrow(RunOverrideError);
    expect(() => normalizeRunOverride({ harness: 'codex', workerId: 'w1', executorKey: 'codex' })).toThrow(/cannot be combined/);
  });

  it('names the harness in the launch comment', () => {
    expect(describeRunOverride({ harness: 'codex', model: 'gpt-5.5' })).toBe(' (харнесс codex, gpt-5.5)');
  });
});

describe('the catalogue', () => {
  it('names the harness of a configured command through the one derivation', () => {
    expect(harnessKeyForCommand(['npx', '@agentclientprotocol/claude-agent-acp'])).toBe('claude');
    expect(harnessKeyForCommand(['python', '-m', 'agentiz_worker.codex_acp'])).toBe('codex');
    expect(harnessKeyForCommand(['agy', 'acp'])).toBe('agy');
    expect(harnessKeyForCommand(null)).toBeNull();
  });

  it('offers Antigravity the four model ids its CLI prints, and the four levels they map onto', () => {
    const profile = harnessProfile('agy')!;
    expect(profile.title).toBe('Antigravity');
    // Exactly what `agy models` prints — the worker applies a level by swapping this suffix.
    expect(profile.models.map((model) => model.id)).toEqual([
      'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-low',
    ]);
    expect(profile.reasoningLevels).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('accepts a launch that names agy and a level', () => {
    expect(normalizeRunOverride({ harness: 'agy', model: 'gemini-4-hydrogen-high', reasoningLevel: 'low' }))
      .toEqual({ harness: 'agy', model: 'gemini-4-hydrogen-high', reasoningLevel: 'low' });
  });

  it('still describes an unknown harness, with no suggestions of its own', () => {
    const profile = harnessProfile('gemini-cli');
    expect(profile).toEqual({ key: 'gemini-cli', title: 'gemini-cli', models: [], reasoningLevels: [] });
  });

  it('spells the launch comment only from what was chosen', () => {
    expect(describeRunOverride(null)).toBe('');
    expect(describeRunOverride({ model: 'sonnet', reasoningLevel: 'high' })).toBe(' (sonnet, глубоко)');
  });
});
