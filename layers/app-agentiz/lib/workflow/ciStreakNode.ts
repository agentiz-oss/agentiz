import type { NodeContext, NodeDocumentation, NodeResult, NodeTypeDefinition } from '@nodeknit/app-workflow';

/**
 * «Сборка упала — чиним, но не бесконечно»: routes a finished CI run by its conclusion and by how
 * many failures of the same workflow on the same branch came in a row. The count lives in the
 * flow's own store (`ctx.store`, per workflow), keyed by repository + branch + CI workflow, and a
 * success resets it — so «3 попытки» means three red builds *in a row*, not three ever.
 *
 * It exists because a repair loop closes through the outside world (fix → push → CI → this event
 * again) and no other guard sees that loop: `maxRounds` counts runs per task, and every repair
 * attempt is a new task.
 */

const DEFAULT_MAX = 3;

const docs: NodeDocumentation = {
  title: 'Сборка: вышла / чинить / позвать человека',
  keywords: ['ci', 'сборка', 'testflight', 'починка', 'попытки'],
  locale: 'ru',
  body: `
## Что делает

Ставится после триггера «Событие репозитория» с событием «CI-прогон завершён». Смотрит на
\`payload.conclusion\` и считает неудачи **подряд** для одного CI-воркфлоу на одной ветке:

- **success** — сборка прошла; счётчик обнуляется;
- **retry** — сборка упала, и это неудача номер \`payload.attempt\` из \`payload.maxAttempts\`:
  пора чинить;
- **giveUp** — упала уже \`Попыток\` раз подряд: дальше чинить сам агент не должен, нужен человек.
  Следующая неудача снова придёт сюда же, пока одна сборка не пройдёт;
- **other** — отменённый или пропущенный прогон (\`cancelled\`, \`skipped\`): не считается ни так,
  ни так.

## Что добавляет в payload

\`attempt\`, \`maxAttempts\`, \`shortSha\` (первые 7 знаков коммита).

## Настройка

\`Попыток\` — сколько раз подряд разрешено чинить (по умолчанию ${DEFAULT_MAX}). Можно сослаться на
переменную процессов: \`{{vars.ciMaxAttempts}}\`.
`,
};

function streakKey(payload: Record<string, unknown>): string {
  return `ci-streak:${payload.repositoryId ?? payload.repository ?? ''}:${payload.branch ?? ''}:${payload.workflowName ?? ''}`;
}

export const ciStreakNode: NodeTypeDefinition = {
  type: 'agentiz.ci.streak',
  name: 'Сборка: вышла / чинить / позвать человека',
  description: 'Маршрутизирует итог CI: success, retry (неудача N из M подряд), giveUp, other',
  docs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['success', 'retry', 'giveUp', 'other'] },
  configSchema: {
    type: 'object',
    properties: {
      maxAttempts: {
        type: 'number',
        title: 'Попыток',
        description: `Сколько неудач подряд чинить самому (по умолчанию ${DEFAULT_MAX})`,
        default: DEFAULT_MAX,
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const configured = Number(ctx.config.maxAttempts);
      const maxAttempts = Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : DEFAULT_MAX;
      const conclusion = String(payload.conclusion ?? '').toLowerCase();
      const key = streakKey(payload);
      const shortSha = String(payload.headSha ?? '').slice(0, 7);
      const previous = Number(await ctx.store.get(key)) || 0;

      if (conclusion === 'success') {
        await ctx.store.set(key, 0);
        return { msg: { ...ctx.msg, payload: { ...payload, attempt: 0, maxAttempts, shortSha } }, output: 'success' };
      }
      if (conclusion !== 'failure' && conclusion !== 'timed_out') {
        return { msg: { ...ctx.msg, payload: { ...payload, attempt: previous, maxAttempts, shortSha } }, output: 'other' };
      }
      const attempt = previous + 1;
      await ctx.store.set(key, attempt);
      ctx.logger.info(`[agentiz.ci.streak] ${key}: неудача ${attempt} подряд из ${maxAttempts}`);
      return {
        msg: { ...ctx.msg, payload: { ...payload, attempt, maxAttempts, shortSha } },
        output: attempt <= maxAttempts ? 'retry' : 'giveUp',
      };
    },
  },
};
