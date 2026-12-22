import type { WireInitializeResult } from '@emdash/core/workspace-server';
import { retry, retrySchedules, throwIfAborted, type Clock } from '@emdash/shared/scheduling';
import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';
import { WorkspaceServerProtocolError } from '../connect/protocol';
import { WorkspaceServerStartPendingError } from './daemon-control';

const readySchedule = retrySchedules.sequence([100, 250, 500, 1_000, 2_000], { repeatLast: true });

/** Only the readiness probe repeats. The caller's signal bounds the entire boot. */
export async function launchAndWait(options: {
  launch(): Promise<void>;
  probe(): Promise<WireInitializeResult>;
  version: string;
  signal: AbortSignal;
  clock: Clock;
  noteFailure?(message: string): void;
}): Promise<WireInitializeResult> {
  const { signal, clock, version, noteFailure } = options;
  throwIfAborted(signal);
  const startError = await options.launch().catch((error: unknown) => {
    throwIfAborted(signal);
    if (!(error instanceof WorkspaceServerStartPendingError)) throw error;
    return error.message;
  });
  noteFailure?.(startError ?? 'Waiting for the workspace server to answer');
  return retry(
    async () => {
      const handshake = await options.probe();
      if (handshake.server.appVersion !== version)
        throw new Error(`Expected workspace server ${version}, got ${handshake.server.appVersion}`);
      return handshake;
    },
    {
      clock,
      signal,
      schedule: readySchedule,
      shouldRetry: (error) =>
        !(error instanceof WorkspaceServerProtocolError || error instanceof SshConnectionFailure),
      onRetry: ({ error }) => {
        const probe = error instanceof Error ? error.message : String(error);
        noteFailure?.(startError ? `${startError}; last probe: ${probe}` : probe);
      },
    }
  );
}
