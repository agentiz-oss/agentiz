import { describe, expect, it } from 'vitest';
import { activityTypes } from './activityTypes';
import { composePushText } from './pushText';

const base = { projectId: 'p1', projectName: 'Resto Marketing', taskTitle: 'Баннер для акции' };

describe('composePushText', () => {
  it('heads the card with project and kind, then task and gist', () => {
    expect(composePushText({ ...base, type: 'interaction.created', title: 'Нужен ответ', body: 'Оставить заголовок как есть?' }))
      .toEqual({ title: '❓ Resto Marketing · вопрос', body: 'Баннер для акции\nОставить заголовок как есть?' });
  });

  it('keeps a headline type\'s own title in the teaser', () => {
    const { body } = composePushText({ ...base, taskTitle: null, type: 'repository.pushed', title: 'o/r: 2 коммит(ов) в main', body: 'abc12345 fix' });
    expect(body).toBe('o/r: 2 коммит(ов) в main — abc12345 fix');
  });

  it('uses the title when a headline type has no body', () => {
    expect(composePushText({ ...base, taskTitle: null, type: 'workflow.notify', title: 'Вышла сборка', body: '' }).body).toBe('Вышла сборка');
  });

  it('does not repeat the title for a fixed-phrase type', () => {
    const { body } = composePushText({ ...base, type: 'run.failed', title: 'Запуск упал', body: 'тесты не прошли' });
    expect(body).toBe('Баннер для акции\nтесты не прошли');
  });

  it('collapses whitespace and clips long text', () => {
    const { body } = composePushText({ ...base, taskTitle: null, type: 'run.failed', title: 't', body: `a\n\n${'b'.repeat(300)}` });
    expect(body.length).toBeLessThanOrEqual(140);
    expect(body.endsWith('…')).toBe(true);
    expect(body).not.toContain('\n');
  });

  it('keeps an installation event\'s own title', () => {
    expect(composePushText({ type: 'server.updated', projectId: null, projectName: '', taskTitle: null, title: 'Сервер обновился', body: 'Новая версия: bbbbbbbb' }))
      .toEqual({ title: '🆕 Сервер обновился', body: 'Новая версия: bbbbbbbb' });
  });

  it('every catalogue type has an emoji', () => {
    for (const def of activityTypes()) expect(def.emoji, def.type).toBeTruthy();
  });
});
