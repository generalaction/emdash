/**
 * ChatTheme is an alias for ResolvedTheme (the full output of buildChatTheme).
 * Kept as a named alias so existing `theme?: ChatTheme` props compile without change.
 */
export type { ResolvedTheme as ChatTheme } from './config';

import { DEFAULT_CONFIG, buildChatTheme, type ResolvedTheme } from './config';

/** The default chat theme. Pass to ChatRoot when no custom config is needed. */
export const DEFAULT_THEME: ResolvedTheme = buildChatTheme(DEFAULT_CONFIG);
