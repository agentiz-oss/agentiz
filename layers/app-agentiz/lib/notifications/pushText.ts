/**
 * What a push reads like — one function, so the title/body of a notification is decided in one
 * place and by the catalogue (`activityTypes.ts`), never by whoever raised the event.
 *
 *   title:  «<emoji> <Проект> · <бейдж>»      — where it happened and what kind of event it is
 *   body:   «<задача>\n<тизер>»               — which task, then the gist
 *
 * The task goes on the first line of the body rather than into a separate field: it renders the
 * same on iOS and Android and on builds that predate this layout. `data` is not touched here.
 */

import { activityTypeDef } from './activityTypes';

export const PUSH_MAX_TEASER = 140;
export const PUSH_MAX_TASK = 70;
export const PUSH_MAX_TITLE = 60;

export interface PushTextInput {
  type: string;
  projectId: string | null;
  title: string;
  body: string;
  projectName: string;
  taskTitle: string | null;
}

function flat(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function clip(text: string, limit: number): string {
  const clean = flat(text);
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1).trimEnd()}…`;
}

export function composePushText(input: PushTextInput): { title: string; body: string } {
  const def = activityTypeDef(input.type);

  // An installation event has no project to head the card with: its own title does that.
  if (!input.projectId || !input.projectName) {
    return { title: clip(`${def.emoji} ${input.title}`, PUSH_MAX_TITLE + 20), body: clip(input.body, PUSH_MAX_TEASER) };
  }

  const title = `${def.emoji} ${clip(input.projectName, 32)} · ${def.badge}`;

  const body = flat(input.body);
  const headline = flat(input.title);
  // `interaction.created` carries the question itself as the body; for a headline type the title is
  // the news and the body is the detail.
  const teaser = def.titleIsContent && headline && !body.startsWith(headline)
    ? (body ? `${headline} — ${body}` : headline)
    : body || headline;

  const lines = [
    input.taskTitle ? clip(input.taskTitle, PUSH_MAX_TASK) : '',
    clip(teaser, PUSH_MAX_TEASER),
  ].filter(Boolean);
  return { title, body: lines.join('\n') };
}
