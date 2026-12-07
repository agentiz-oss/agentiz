import type { NodeDocumentation, NodeTypeDefinition } from '@nodeknit/app-workflow';

/**
 * A trigger that never fires by itself: the entry of a branch somebody starts by name — an `action`
 * workflow variable («опубликовать сейчас»), `agentiz.fireWorkflowTrigger`. Without it such a branch
 * hung off a cron with a year-long interval, which does fire once a year and reads as a bug.
 */

const docs: NodeDocumentation = {
  title: 'Ручной запуск',
  keywords: ['ручной', 'кнопка', 'действие', 'manual', 'запустить сейчас'],
  locale: 'ru',
  body: `
## Когда срабатывает

Никогда сам. Ветку за ним запускают по имени:

- переменная процессов типа «действие» (\`{specId, nodeId}\` этого узла) — её может «нажать»
  человек через MCP или агент через Agent API, если переменная ему открыта;
- \`agentiz.fireWorkflowTrigger\` — для отладки.

## Что в \`payload\`

То, что передал запускающий: у действия это \`projectId\`, \`firedBy\` (имя переменной) и
\`requestedByRunId\`, если нажал агент.
`,
};

export const manualTriggerNode: NodeTypeDefinition = {
  type: 'agentiz.manual',
  name: 'Ручной запуск',
  description: 'Сам не срабатывает: ветку запускают по имени (действие-переменная, fireWorkflowTrigger)',
  docs,
  category: 'Agentiz',
  kind: 'trigger',
  ports: { inputs: 0, outputs: ['out'] },
  configSchema: { type: 'object', properties: {} },
  trigger: {
    bind(): void {},
    unbind(): void {},
  },
};
