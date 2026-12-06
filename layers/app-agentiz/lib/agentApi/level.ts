import type { PipelineSpecDef } from '../../types/agentiz';

/** 0 — no Agent API, 1 — tasks/threads/runs, 2 — plus project configuration (director). */
export type AgentApiLevel = 0 | 1 | 2;

export function agentApiLevel(spec: Pick<PipelineSpecDef, 'agentApi'> | null | undefined): AgentApiLevel {
  const value = spec?.agentApi;
  if (value === 'director') return 2;
  return value === true ? 1 : 0;
}
