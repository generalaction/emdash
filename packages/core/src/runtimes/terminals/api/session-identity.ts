import { resourceKeyFromFileRef } from '#primitives/path/api';
import type { TerminalKey } from './schemas';

/**
 * The terminals runtime's key for a terminal. It is also the identity stored on the terminal's
 * tmux session, which outlives the runtime and is looked up by later versions: changing it
 * orphans the sessions users already have.
 */
export function terminalSessionIdentity(key: TerminalKey): string {
  return `${resourceKeyFromFileRef(key.workspace)}:${key.id}`;
}
