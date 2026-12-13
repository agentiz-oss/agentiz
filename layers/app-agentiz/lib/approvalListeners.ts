import type { AgentApprovalRequest } from '../models/AgentApprovalRequest';

/**
 * Who else cares when a person decides a request. A layer that opened a request for its own
 * reasons (the Telegram bot asks a question in the chat *and* puts it in the inbox) must deliver
 * the answer its own way — into the chat, as a comment that starts the next round — and the core
 * knows nothing about it. A listener that returns `true` has written the answer itself, so the
 * core does not add its silent «request.answer» comment beside it.
 *
 * On a `Symbol.for` global: under tsx a module can be instantiated twice and a plain array would
 * split in two.
 */

export interface ApprovalAnswer {
  /** The person's text (voice already transcribed) — empty when they only picked an option. */
  comment: string;
  option: { key: string; label: string } | null;
  /** File names uploaded with the answer; the files themselves are already on the request's task. */
  files: string[];
  answeredBy: string | null;
}

export type ApprovalDecidedListener = (approval: AgentApprovalRequest, answer: ApprovalAnswer) => Promise<boolean | void>;

const KEY = Symbol.for('agentiz.approvalDecidedListeners');

function registry(): Map<string, ApprovalDecidedListener> {
  const holder = globalThis as unknown as Record<symbol, Map<string, ApprovalDecidedListener>>;
  if (!holder[KEY]) holder[KEY] = new Map();
  return holder[KEY];
}

export function registerApprovalDecidedListener(id: string, listener: ApprovalDecidedListener): void {
  registry().set(id, listener);
}

export function unregisterApprovalDecidedListener(id: string): void {
  registry().delete(id);
}

/** Runs every listener; true when any of them took the answer over. A failing listener never undoes the decision. */
export async function notifyApprovalDecided(approval: AgentApprovalRequest, answer: ApprovalAnswer): Promise<boolean> {
  let handled = false;
  for (const [id, listener] of registry()) {
    try {
      if ((await listener(approval, answer)) === true) handled = true;
    } catch (error) {
      console.error(`[agentiz] approval listener ${id} failed`, error);
    }
  }
  return handled;
}
