import { readFile } from 'node:fs/promises';
import type { Logger } from '@emdash/shared/logger';
import { z } from 'zod';

/**
 * Host-local on purpose: this key is not in `hostSettingsSchema`, so the `hostSettings` wire contract
 * can neither return nor set it. The host settings runtime keeps it, like any key it does not know,
 * when a client saves other settings.
 */
const agentEnvPassthroughFileSchema = z.object({
  agentEnvPassthrough: z.array(z.string()).optional(),
});

/**
 * Reads the `agentEnvPassthrough` names from the settings file of this host before an agent spawn.
 * A missing or invalid file gives no extra names, so the agent still starts with the built-in
 * allowlist.
 */
export async function readAgentEnvPassthrough(
  hostSettingsPath: string | undefined,
  logger?: Logger
): Promise<readonly string[]> {
  if (!hostSettingsPath) return [];
  try {
    const content: unknown = JSON.parse(await readFile(hostSettingsPath, 'utf8'));
    return agentEnvPassthroughFileSchema.parse(content).agentEnvPassthrough ?? [];
  } catch (error) {
    // No file means no host settings: nothing to report.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger?.warn('agentEnvPassthrough ignored: could not read the host settings file', {
        error: String(error),
      });
    }
    return [];
  }
}
