import { AbstractCollectionHandler } from '@nodeknit/app-manager';
import type { AppManager, CollectionItem } from '@nodeknit/app-manager';

/**
 * Speech-to-text as an extension point: the core needs it (a voice answer to an agent's request is
 * read by the agent as text) but owns no provider and no key. The layer that already configures a
 * transcription service (app-agentiz-telegram, `setTranscription`) contributes it through the
 * `speechToText` collection; with nobody contributing, a voice answer simply stays a file.
 *
 * Registry on a `Symbol.for` global — under tsx a module may be instantiated twice (AGENTS.md).
 */
export interface SpeechToTextProvider {
  id: string;
  /** Text of the audio, or throws with the provider's own message. */
  transcribe(audio: Buffer, fileName: string): Promise<string>;
}

export const SPEECH_TO_TEXT_COLLECTION = 'speechToText';

const KEY = Symbol.for('agentiz.speechToText.providers');

function registry(): Map<string, SpeechToTextProvider> {
  const holder = globalThis as unknown as Record<symbol, Map<string, SpeechToTextProvider> | undefined>;
  if (!holder[KEY]) holder[KEY] = new Map();
  return holder[KEY]!;
}

export function registerSpeechToText(provider: SpeechToTextProvider): void {
  registry().set(provider.id, provider);
}

export function unregisterSpeechToText(id: string): void {
  registry().delete(id);
}

/** The first registered provider, or null — the caller decides what "no transcription" means. */
export function speechToText(): SpeechToTextProvider | null {
  return registry().values().next().value ?? null;
}

function isProvider(item: unknown): item is SpeechToTextProvider {
  const candidate = item as SpeechToTextProvider | null;
  return Boolean(candidate && typeof candidate.id === 'string' && typeof candidate.transcribe === 'function');
}

export class SpeechToTextCollectionHandler extends AbstractCollectionHandler {
  async process(_appManager: AppManager, data: CollectionItem[]): Promise<void> {
    for (const { appId, item } of data ?? []) {
      if (!isProvider(item)) {
        console.warn(`[app-agentiz] ${appId} contributed an invalid speechToText item, skipped`);
        continue;
      }
      registerSpeechToText(item);
    }
  }

  async unprocess(_appManager: AppManager, data: CollectionItem[]): Promise<void> {
    for (const { item } of data ?? []) {
      if (isProvider(item)) unregisterSpeechToText(item.id);
    }
  }
}
