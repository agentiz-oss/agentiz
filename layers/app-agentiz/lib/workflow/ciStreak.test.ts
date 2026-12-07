import { describe, expect, it } from 'vitest';
import type { NodeContext } from '@nodeknit/app-workflow';
import { ciStreakNode } from './ciStreakNode';

const store = new Map<string, unknown>();
function run(conclusion: string, config: Record<string, unknown> = { maxAttempts: 3 }) {
  const ctx = {
    msg: { payload: { repositoryId: 'r1', branch: 'main', workflowName: 'ios', conclusion, headSha: 'abcdef123456' } },
    config, specId: 's', runId: 'w', nodeId: 'n',
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    store: { get: async (key: string): Promise<unknown> => store.get(key), set: async (key: string, value: unknown): Promise<void> => { store.set(key, value); } },
    emit: () => {},
    host: { checkPermission: async (): Promise<boolean> => true, resolveSecret: async (): Promise<undefined> => undefined, notify: async (): Promise<void> => {}, now: (): Date => new Date() },
  } as unknown as NodeContext;
  return ciStreakNode.executor!.execute(ctx) as Promise<{ output: string; msg: { payload: Record<string, unknown> } }>;
}

describe('agentiz.ci.streak', () => {
  it('counts failures in a row, gives up after maxAttempts, and a green build resets the count', async () => {
    expect((await run('failure')).output).toBe('retry');
    expect((await run('failure')).msg.payload.attempt).toBe(2);
    expect((await run('cancelled')).output).toBe('other');
    const third = await run('failure');
    expect([third.output, third.msg.payload.attempt, third.msg.payload.shortSha]).toEqual(['retry', 3, 'abcdef1']);
    expect((await run('failure')).output).toBe('giveUp');
    expect((await run('success')).output).toBe('success');
    expect((await run('failure')).msg.payload.attempt).toBe(1);
  });
});
