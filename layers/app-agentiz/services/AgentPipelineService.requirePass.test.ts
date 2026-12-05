import { describe, expect, it, vi } from 'vitest';
vi.mock('@nodeknit/app-adminizer', () => ({
  AdminizerField: (): PropertyDecorator => (_target: object, _key: string | symbol): void => {},
  AdminizerModel: (): ClassDecorator => (_target: Function): void => {},
  AbstractNotificationService: class {
    protected adminizer: any;
    constructor(adminizer: any) {
      this.adminizer = adminizer;
    }
  },
}));
import { AgentPipelineService } from './AgentPipelineService';

/** `finalAction.requirePass`: only an explicit pass delivers; without the flag nothing changes. */
describe('AgentPipelineService.verdictBlocksDelivery', () => {
  const gated = { type: 'commit' as const, requirePass: true };

  it('delivers on pass', () => {
    expect(AgentPipelineService.verdictBlocksDelivery(gated, 'pass')).toBe(false);
  });

  it('blocks on fail and on a missing marker', () => {
    expect(AgentPipelineService.verdictBlocksDelivery(gated, 'fail')).toBe(true);
    expect(AgentPipelineService.verdictBlocksDelivery(gated, null)).toBe(true);
  });

  it('keeps the old behaviour when the flag is absent', () => {
    expect(AgentPipelineService.verdictBlocksDelivery({ type: 'commit' }, 'fail')).toBe(false);
    expect(AgentPipelineService.verdictBlocksDelivery(undefined, 'fail')).toBe(false);
  });

  it('says why in the run log', () => {
    expect(AgentPipelineService.verdictBlockedMessage('fail', 'tests red')).toContain('verdict fail: tests red');
    expect(AgentPipelineService.verdictBlockedMessage(null, null)).toContain('no verdict marker');
  });
});
