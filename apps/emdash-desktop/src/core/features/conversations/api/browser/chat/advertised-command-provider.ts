/**
 * advertised-command-provider — resolves slash-command tokens for chat-ui.
 *
 * Each ACP conversation registers a getter that returns its current advertised
 * command names.  The singleton `AdvertisedCommandProvider` resolves tokens
 * against the set registered for the given conversation URI, so only commands
 * the agent actually advertises become chips in the transcript.
 */

import type { ChatCommandMeta, CommandProvider } from '@emdash/chat-ui';

// Task-scoped stores can overlap during the tab-close grace period after a move.
// Prefer the newest live registration; each store releases only its own getter.
const registry = new Map<string, Array<() => string[]>>();

export function registerConversationCommands(uri: string, getNames: () => string[]): void {
  registry.set(uri, [...(registry.get(uri) ?? []), getNames]);
}

export function unregisterConversationCommands(uri: string, getNames: () => string[]): void {
  const remaining = registry.get(uri)?.filter((owner) => owner !== getNames);
  if (remaining?.length) registry.set(uri, remaining);
  else registry.delete(uri);
}

/**
 * Singleton CommandProvider that resolves tokens only when the uri is
 * registered and the token is in that conversation's advertised command names.
 */
export const advertisedCommandProvider: CommandProvider = {
  resolve(token: string, uri?: string): ChatCommandMeta | null {
    if (!uri) return null;
    const getNames = registry.get(uri)?.at(-1);
    if (!getNames) return null;
    const names = getNames();
    if (!names.includes(token)) return null;
    return { name: token };
  },
};
