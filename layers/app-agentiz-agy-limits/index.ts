import { AbstractApp, AppManager, Collection } from '@nodeknit/app-manager';
import { agyLimitProvider } from './lib/agyLimitProvider';
import type { HarnessLimitProvider } from '../app-agentiz/lib/harnessLimits';

/** Antigravity-specific usage vocabulary, contributed without making the capacity core know it. */
export class AppAgentizAgyLimits extends AbstractApp {
  appId: string = 'app-agentiz-agy-limits';
  name: string = 'App Agentiz Agy Limits';

  @Collection
  harnessLimitProviders: HarnessLimitProvider[] = [agyLimitProvider];

  constructor(appManager: AppManager) {
    super(appManager);
  }

  async mount(): Promise<void> {}

  async unmount(): Promise<void> {}
}

export default AppAgentizAgyLimits;
