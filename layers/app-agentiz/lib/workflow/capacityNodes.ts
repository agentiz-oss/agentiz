import { Op } from 'sequelize';
import type { NodeContext, NodeDocumentation, NodeResult, NodeTypeDefinition, TriggerBindingContext } from '@nodeknit/app-workflow';
import { AgentHarnessSubscription } from '../../models/AgentHarnessSubscription';
import { AgentRun } from '../../models/AgentRun';
import { AgentTask } from '../../models/AgentTask';
import { AgentWorkflowMark } from '../../models/AgentWorkflowMark';
import { TaskDependencyService } from '../../services/TaskDependencyService';
import { trackDetachedWork } from '../detachedWork';
import {
  SAME_POINT_TOLERANCE_MS,
  dueWindowPoints,
  parsePoints,
  pickWindow,
  readingAgeMs,
  usedNow,
  type WindowReading,
} from '../capacityWindows';

/**
 * Nodes that let a flow see subscription limits and the project's own quiet:
 *
 *   `agentiz.capacity.window`  — a trigger: the window of a subscription opened / reached its middle
 *   `agentiz.capacity.check`   — «used less than N%?» → room / full / unknown
 *   `agentiz.project.idle`     — nobody has work: no open role tasks, no runs in flight
 *   `agentiz.cooldown`         — «not more often than N minutes» measured from the last task with a tag
 *
 * They exist so that «планёрка в начале и в середине окна подписки» is a graph and not a script on
 * somebody's machine. The numbers the worker reports every two minutes were already on the server;
 * a flow could only not read them. Nothing here keeps state in memory that matters: the trigger's
 * «already fired» is a row, and the cooldown is derived from tasks that exist anyway, so a restart
 * of the server neither repeats a point nor forgets a pause.
 */

const SUBSCRIPTION_FIELD = {
  type: 'string',
  title: 'Подписка',
  description:
    'Имя подписки, как его печатает agentiz.capacity: «worker-2/claude», «worker-2/codex».'
    + ' Можно сослаться на переменную процессов: «worker-2/{{vars.engine}}» — тогда один переключатель'
    + ' харнесса двигает и запуск планёрок',
} as const;

const WINDOW_FIELD = {
  type: 'string',
  title: 'Окно',
  description:
    '«short» — сессионное окно (5h у Claude, primary у Codex), «weekly» — недельное,'
    + ' либо точный ключ окна из agentiz.capacity. По умолчанию short',
  default: 'short',
} as const;

async function loadWindows(name: string): Promise<{ subscription: AgentHarnessSubscription | null; windows: WindowReading[] }> {
  if (!name.trim()) return { subscription: null, windows: [] };
  const subscription = await AgentHarnessSubscription.findOne({ where: { name: name.trim() } });
  return { subscription, windows: (subscription?.windows ?? []) as WindowReading[] };
}

function harnessOf(name: string): string {
  return name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
}

// ---------------------------------------------------------------------------------------------
// Trigger: the window opened / reached its middle
// ---------------------------------------------------------------------------------------------

const DEFAULT_LATE_MINUTES = 30;
const DEFAULT_POLL_SECONDS = 30;
const MARK_KEEP_DAYS = 14;

const windowDocs: NodeDocumentation = {
  title: 'Окно подписки открылось / дошло до середины',
  keywords: ['подписка', 'окно', 'лимит', 'планёрка', 'claude', 'codex', '5h', 'capacity'],
  locale: 'ru',
  body: `
## Когда срабатывает

Сервер раз в полминуты смотрит на окно подписки (данные присылает воркер каждые две минуты) и запускает
ветку, когда наступает одна из **точек окна**. По умолчанию их две: \`start\` — окно открылось, \`mid\` —
прошло 2 ч 30 мин. Опоздавшую больше чем на «Допуск» точку не догоняет, а пропускает.

Каждая точка срабатывает **один раз**, даже если сервер перезапускали: сработавшие точки лежат в базе.
Смещение \`resetsAt\` между двумя отчётами (до минуты) учитывается — это та же точка.

## Что в \`payload\`

\`point\` (имя точки или \`reopen\`), \`windowStart\`, \`resetsAt\`, \`usedPercent\`, \`subscription\`,
\`harness\` (хвост имени подписки: claude, codex), \`window\` (ключ окна).

## Окно, которое само не откроется

У Claude Agentiz держит окна открытыми (у подписки включено «держать окна открытыми»). У Codex окно
открывается только когда что-то запущено. Поэтому у такой подписки **закрывшееся окно** — не повод ждать,
а сигнал начать работу: узел срабатывает точкой \`reopen\`. Режим «Открывать закрытое» — auto решает по
подписке сам.

## Настройка

\`Подписка\` — имя из agentiz.capacity; в нём можно использовать переменную процессов
(\`worker-2/{{vars.engine}}\`): при смене значения узел перепривязывается сам.
`,
};

const timers = new Map<string, ReturnType<typeof setInterval>>();
const ticking = new Set<string>();
const warned = new Set<string>();

async function alreadyFired(specId: string, nodeId: string, name: string, at: Date): Promise<boolean> {
  const found = await AgentWorkflowMark.findOne({
    where: {
      specId,
      nodeId,
      name,
      at: { [Op.between]: [new Date(at.getTime() - SAME_POINT_TOLERANCE_MS), new Date(at.getTime() + SAME_POINT_TOLERANCE_MS)] },
    },
  });
  return Boolean(found);
}

/** One look at the subscription. Exported for tests; the timer below only calls it. */
export async function capacityWindowTick(ctx: TriggerBindingContext, now: Date = ctx.host.now()): Promise<number> {
  const subscriptionName = String(ctx.config.subscription ?? '').trim();
  const selector = String(ctx.config.window ?? 'short').trim() || 'short';
  const { subscription, windows } = await loadWindows(subscriptionName);
  if (!subscription) {
    const key = `${ctx.listenerKey}:${subscriptionName}`;
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`[agentiz.capacity.window] ${ctx.listenerKey}: подписки «${subscriptionName}» нет — узел ждёт`);
    }
    return 0;
  }
  const window = pickWindow(windows, selector);
  const reopenSetting = String(ctx.config.reopen ?? 'auto').trim().toLowerCase();
  const reopenClosed = reopenSetting === 'yes' ? true : reopenSetting === 'no' ? false : !subscription.keepWindowsOpen;
  const lateMinutes = Number.isFinite(Number(ctx.config.lateMinutes)) && Number(ctx.config.lateMinutes) >= 0
    ? Number(ctx.config.lateMinutes)
    : DEFAULT_LATE_MINUTES;
  const due = dueWindowPoints({ window, points: parsePoints(ctx.config.points), lateMinutes, reopenClosed, now });
  let fired = 0;
  for (const point of due) {
    const name = `${subscriptionName}:${point.name}`;
    if (await alreadyFired(ctx.specId, ctx.nodeId, name, point.at)) continue;
    // Mark first, fire second: a run that dies after starting must not be started again by the next
    // tick; a point lost to a crash between the two is skipped, which the allowance already allows for.
    await AgentWorkflowMark.create({ specId: ctx.specId, nodeId: ctx.nodeId, name, at: point.at });
    fired += 1;
    void trackDetachedWork(
      ctx.fire({
        payload: {
          point: point.name,
          kind: point.kind,
          windowStart: point.windowStart.toISOString(),
          resetsAt: window?.resetsAt ?? null,
          usedPercent: window ? usedNow(window, now) : null,
          subscription: subscriptionName,
          harness: harnessOf(subscriptionName),
          window: window?.key ?? selector,
          firedAt: now.toISOString(),
        },
      }),
    ).catch((error) => {
      console.error(`[agentiz.capacity.window] ${ctx.listenerKey}: запуск не удался:`, error);
    });
  }
  if (fired === 0 && Math.random() < 0.01) {
    await AgentWorkflowMark.destroy({ where: { specId: ctx.specId, nodeId: ctx.nodeId, createdAt: { [Op.lt]: new Date(now.getTime() - MARK_KEEP_DAYS * 86_400_000) } } });
  }
  return fired;
}

export const capacityWindowNode: NodeTypeDefinition = {
  type: 'agentiz.capacity.window',
  name: 'Окно подписки открылось / дошло до середины',
  description: 'Срабатывает один раз на каждую точку окна подписки (начало, середина), по данным воркера',
  docs: windowDocs,
  category: 'Agentiz',
  kind: 'trigger',
  ports: { inputs: 0, outputs: ['out'] },
  configSchema: {
    type: 'object',
    properties: {
      subscription: SUBSCRIPTION_FIELD,
      window: WINDOW_FIELD,
      points: {
        type: 'string',
        title: 'Точки окна',
        description: 'Имя:минуты от открытия окна через запятую. По умолчанию «start:0, mid:150»',
        default: 'start:0, mid:150',
      },
      lateMinutes: {
        type: 'number',
        title: 'Допуск опоздания, минут',
        description: `Сколько после момента точку ещё можно запустить (по умолчанию ${DEFAULT_LATE_MINUTES})`,
        default: DEFAULT_LATE_MINUTES,
      },
      reopen: {
        type: 'string',
        title: 'Открывать закрытое окно',
        description: 'auto (по подписке: если окна сама не держит открытыми — да) / yes / no',
        default: 'auto',
      },
    },
  },
  trigger: {
    bind(ctx: TriggerBindingContext): void {
      timers.get(ctx.listenerKey) && clearInterval(timers.get(ctx.listenerKey) as ReturnType<typeof setInterval>);
      timers.delete(ctx.listenerKey);
      if (!String(ctx.config.subscription ?? '').trim()) {
        console.warn(`[agentiz.capacity.window] ${ctx.listenerKey} is not configured (no subscription)`);
        return;
      }
      const seconds = Math.max(10, Number(ctx.config.pollSeconds) || DEFAULT_POLL_SECONDS);
      const run = (): void => {
        // One tick at a time per node: a slow database must not stack ticks that would all see "not fired yet".
        if (ticking.has(ctx.listenerKey)) return;
        ticking.add(ctx.listenerKey);
        void trackDetachedWork(capacityWindowTick(ctx))
          .catch((error) => console.error(`[agentiz.capacity.window] ${ctx.listenerKey}:`, error))
          .finally(() => ticking.delete(ctx.listenerKey));
      };
      const timer = setInterval(run, seconds * 1000);
      timer.unref?.();
      timers.set(ctx.listenerKey, timer);
      run();
    },
    unbind(ctx: TriggerBindingContext): void {
      const timer = timers.get(ctx.listenerKey);
      if (timer) clearInterval(timer);
      timers.delete(ctx.listenerKey);
    },
  },
};

// ---------------------------------------------------------------------------------------------
// Condition: used less than N %
// ---------------------------------------------------------------------------------------------

const DEFAULT_LESS_THAN = 75;
const DEFAULT_MAX_AGE_MINUTES = 10;

const checkDocs: NodeDocumentation = {
  title: 'Лимит подписки: есть запас?',
  keywords: ['лимит', 'подписка', 'запас', 'потолок', 'процент', 'capacity', 'недельный'],
  locale: 'ru',
  body: `
## Что делает

Читает окно подписки и сравнивает «сколько израсходовано» с порогом:

- **room** — израсходовано меньше «Порог, %»;
- **full** — порог достигнут или превышен;
- **unknown** — подписки или окна нет, либо замер старше «Свежесть замера» (воркер не присылает данные —
  решать по старому числу нельзя). Ветку \`unknown\` стоит вести в уведомление, а не в запуск.

Окно, которое уже сбросилось, считается пустым: отчёт о сбросе приходит с задержкой до двух минут.

## Недельный потолок

Тот же узел с окном «weekly» и порогом 85 — это «недельный лимит выше порога останавливает всё».

## Что добавляет в \`payload\`

\`capacity\`: \`{ subscription, window, usedPercent, lessThan, resetsAt, ageMinutes }\`.

## Настройка

Порог и подписка принимают переменные процессов (\`{{vars.idleMaxUsed}}\`, \`worker-2/{{vars.engine}}\`),
поэтому совет меняет их в панели, не трогая граф.
`,
};

export const capacityCheckNode: NodeTypeDefinition = {
  type: 'agentiz.capacity.check',
  name: 'Лимит подписки: есть запас?',
  description: 'Сравнивает израсходованное в окне подписки с порогом: room / full / unknown',
  docs: checkDocs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['room', 'full', 'unknown'] },
  configSchema: {
    type: 'object',
    properties: {
      subscription: SUBSCRIPTION_FIELD,
      window: WINDOW_FIELD,
      lessThan: {
        type: 'number',
        title: 'Порог, %',
        description: `Запас есть, пока израсходовано меньше (по умолчанию ${DEFAULT_LESS_THAN})`,
        default: DEFAULT_LESS_THAN,
      },
      maxAgeMinutes: {
        type: 'number',
        title: 'Свежесть замера, минут',
        description: `Замер старше — выход unknown (по умолчанию ${DEFAULT_MAX_AGE_MINUTES}; 0 — не проверять)`,
        default: DEFAULT_MAX_AGE_MINUTES,
      },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const name = String(ctx.config.subscription ?? '').trim();
      const selector = String(ctx.config.window ?? 'short').trim() || 'short';
      const configuredLess = Number(ctx.config.lessThan);
      const lessThan = Number.isFinite(configuredLess) && configuredLess > 0 ? configuredLess : DEFAULT_LESS_THAN;
      const configuredAge = Number(ctx.config.maxAgeMinutes);
      const maxAge = Number.isFinite(configuredAge) && configuredAge >= 0 ? configuredAge : DEFAULT_MAX_AGE_MINUTES;
      const now = new Date();
      const { windows } = await loadWindows(name);
      const window = pickWindow(windows, selector);
      const capacity: Record<string, unknown> = { subscription: name, window: window?.key ?? selector, lessThan };
      const answer = (output: 'room' | 'full' | 'unknown', extra: Record<string, unknown> = {}): NodeResult => ({
        msg: { ...ctx.msg, payload: { ...payload, capacity: { ...capacity, ...extra } } },
        output,
      });
      if (!window) {
        ctx.logger.warn(`[agentiz.capacity.check] «${name}»: окна «${selector}» нет`);
        return answer('unknown', { reason: 'no window' });
      }
      const used = usedNow(window, now);
      const ageMs = readingAgeMs(window, now);
      const closed = window.resetsAt ? new Date(window.resetsAt).getTime() <= now.getTime() : false;
      const ageMinutes = ageMs === null ? null : Math.round(ageMs / 60_000);
      const detail = { usedPercent: used, resetsAt: window.resetsAt ?? null, ageMinutes };
      if (!closed && maxAge > 0 && ageMs !== null && ageMs > maxAge * 60_000) {
        return answer('unknown', { ...detail, reason: `reading is ${ageMinutes} min old` });
      }
      return answer(used < lessThan ? 'room' : 'full', detail);
    },
  },
};

// ---------------------------------------------------------------------------------------------
// Project quiet: nobody has work
// ---------------------------------------------------------------------------------------------

const OPEN_TASK_STATUSES = ['new', 'queued', 'running', 'waiting_review'];
const DEFAULT_WORK_TAGS = 'role:*, director-daily, board:directive';

function tagList(raw: unknown, fallback: string): string[] {
  const text = String(raw ?? '').trim() || fallback;
  return text.split(/[,;\n]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
}

function tagMatches(tags: string[], patterns: string[]): boolean {
  const have = tags.map((tag) => tag.toLowerCase());
  return patterns.some((pattern) => (pattern.endsWith('*') ? have.some((tag) => tag.startsWith(pattern.slice(0, -1))) : have.includes(pattern)));
}

function projectIdOf(ctx: NodeContext): string {
  const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
  return String(ctx.config.projectId || payload.projectId || '').trim();
}

const idleDocs: NodeDocumentation = {
  title: 'Проект без работы?',
  keywords: ['простой', 'свободны', 'нет задач', 'idle', 'занятость'],
  locale: 'ru',
  body: `
## Что делает

Отвечает на вопрос «роли свободны?»:

- **busy** — есть открытая задача с одной из «Меток работы» (не ждущая другой задачи и без метки из
  «Не считать»), либо идёт или стоит в очереди запуск проекта;
- **idle** — ничего такого нет.

«Открытая» — статусы new, queued, running, waiting_review. Задача, которая ждёт другие задачи
(зависимости Agentiz) или лежит с меткой hold, работой не считается: её никто не выполняет.

## Метки работы

Через запятую; \`role:*\` — любая метка, начинающаяся с «role:». По умолчанию «${DEFAULT_WORK_TAGS}».

## Что добавляет в \`payload\`

\`idle\`: \`{ busyBy }\` — что именно заняло проект (для журнала).
`,
};

export const projectIdleNode: NodeTypeDefinition = {
  type: 'agentiz.project.idle',
  name: 'Проект без работы?',
  description: 'idle — у ролей нет открытых задач и запусков; busy — есть',
  docs: idleDocs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['idle', 'busy'] },
  configSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', title: 'Проект (id)', description: 'Пусто = проект из msg.payload.projectId' },
      workTags: { type: 'string', title: 'Метки работы', description: `Через запятую; role:* — по префиксу. По умолчанию ${DEFAULT_WORK_TAGS}`, default: DEFAULT_WORK_TAGS },
      ignoreTags: { type: 'string', title: 'Не считать', description: 'Метки задач, которые работой не считаются. По умолчанию hold', default: 'hold' },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const projectId = projectIdOf(ctx);
      if (!projectId) throw new Error('agentiz.project.idle: не указан проект (projectId в настройке или в payload)');
      const workTags = tagList(ctx.config.workTags, DEFAULT_WORK_TAGS);
      const ignoreTags = tagList(ctx.config.ignoreTags, 'hold');
      const answer = (output: 'idle' | 'busy', busyBy: string | null): NodeResult => ({
        msg: { ...ctx.msg, payload: { ...payload, projectId, idle: { busyBy } } },
        output,
      });
      const tasks = await AgentTask.findAll({
        where: { projectId, status: { [Op.in]: OPEN_TASK_STATUSES } },
        attributes: ['id', 'title', 'status', 'tags'],
        order: [['createdAt', 'DESC']],
        limit: 200,
      });
      for (const task of tasks) {
        const tags = (task.tags ?? []) as string[];
        if (!tagMatches(tags, workTags) || tagMatches(tags, ignoreTags)) continue;
        if (await TaskDependencyService.isWaiting(task.id)) continue;
        return answer('busy', `задача «${task.title}» (${task.status})`);
      }
      const run = await AgentRun.findOne({ where: { projectId, status: { [Op.in]: ['pending', 'running'] } }, attributes: ['id', 'status'] });
      if (run) return answer('busy', `запуск ${run.id.slice(0, 8)} (${run.status})`);
      return answer('idle', null);
    },
  },
};

// ---------------------------------------------------------------------------------------------
// Pause: not more often than N minutes
// ---------------------------------------------------------------------------------------------

const cooldownDocs: NodeDocumentation = {
  title: 'Пауза между запусками',
  keywords: ['пауза', 'не чаще', 'интервал', 'планёрка', 'cooldown'],
  locale: 'ru',
  body: `
## Что делает

Смотрит, когда в проекте появилась последняя задача с меткой (например, \`director-daily\` — планёрка),
и пропускает дальше только если прошло достаточно времени:

- **go** — можно;
- **wait** — рано.

Состояния в узле нет: время берётся из самих задач, поэтому перезапуск сервера паузу не сбрасывает.

## Пауза после пустой планёрки

Если последняя такая задача помечена ещё и «Меткой пустой» (например, \`director-idle\` — планёрка
по простою), а после неё не появилось ни одной задачи с «Меткой работы» (\`role:\`), пауза длиннее
(«Пауза после пустой»). Так планёрка по простою не крутится вхолостую.

## Что добавляет в \`payload\`

\`cooldown\`: \`{ lastAt, waitMinutes }\` — когда была последняя и сколько ещё ждать.
`,
};

export const cooldownNode: NodeTypeDefinition = {
  type: 'agentiz.cooldown',
  name: 'Пауза между запусками',
  description: 'Не чаще чем раз в N минут от последней задачи с меткой; после пустой — дольше',
  docs: cooldownDocs,
  category: 'Agentiz',
  kind: 'server',
  ports: { inputs: 1, outputs: ['go', 'wait'] },
  configSchema: {
    type: 'object',
    properties: {
      projectId: { type: 'string', title: 'Проект (id)', description: 'Пусто = проект из msg.payload.projectId' },
      tag: { type: 'string', title: 'Метка задач', description: 'От создания последней такой задачи считается пауза. Например: director-daily' },
      minutes: { type: 'number', title: 'Пауза, минут', description: 'По умолчанию 20', default: 20 },
      emptyTag: { type: 'string', title: 'Метка пустой', description: 'Задача, после которой нужна длинная пауза, если работы не появилось. Например: director-idle' },
      emptyMinutes: { type: 'number', title: 'Пауза после пустой, минут', description: 'По умолчанию 120', default: 120 },
      workTagPrefix: { type: 'string', title: 'Метка работы', description: 'Появление такой задачи после планёрки значит «не пустая». По умолчанию role:', default: 'role:' },
    },
  },
  executor: {
    async execute(ctx: NodeContext): Promise<NodeResult> {
      const payload = (ctx.msg.payload as Record<string, unknown> | undefined) ?? {};
      const projectId = projectIdOf(ctx);
      const tag = String(ctx.config.tag ?? '').trim().toLowerCase();
      if (!projectId) throw new Error('agentiz.cooldown: не указан проект (projectId в настройке или в payload)');
      if (!tag) throw new Error('agentiz.cooldown: не указана метка задач');
      const number = (value: unknown, fallback: number): number => (Number.isFinite(Number(value)) && Number(value) >= 0 && String(value ?? '') !== '' ? Number(value) : fallback);
      const minutes = number(ctx.config.minutes, 20);
      const emptyMinutes = number(ctx.config.emptyMinutes, 120);
      const emptyTag = String(ctx.config.emptyTag ?? '').trim().toLowerCase();
      const workPrefix = String(ctx.config.workTagPrefix ?? 'role:').trim().toLowerCase() || 'role:';
      const now = new Date();
      const recent = await AgentTask.findAll({
        where: { projectId },
        attributes: ['id', 'tags', 'createdAt'],
        order: [['createdAt', 'DESC']],
        limit: 200,
      });
      const has = (task: AgentTask, wanted: string): boolean => ((task.tags ?? []) as string[]).some((item) => item.toLowerCase() === wanted);
      const last = recent.find((task) => has(task, tag));
      const answer = (output: 'go' | 'wait', lastAt: Date | null, waitMinutes: number): NodeResult => ({
        msg: { ...ctx.msg, payload: { ...payload, projectId, cooldown: { lastAt: lastAt?.toISOString() ?? null, waitMinutes } } },
        output,
      });
      if (!last) return answer('go', null, 0);
      let required = minutes;
      if (emptyTag && has(last, emptyTag)) {
        const gotWork = recent.some((task) => task.createdAt.getTime() > last.createdAt.getTime()
          && ((task.tags ?? []) as string[]).some((item) => item.toLowerCase().startsWith(workPrefix)));
        if (!gotWork) required = Math.max(required, emptyMinutes);
      }
      const elapsed = (now.getTime() - last.createdAt.getTime()) / 60_000;
      return elapsed >= required ? answer('go', last.createdAt, 0) : answer('wait', last.createdAt, Math.ceil(required - elapsed));
    },
  },
};

export const capacityNodes: NodeTypeDefinition[] = [capacityWindowNode, capacityCheckNode, projectIdleNode, cooldownNode];
