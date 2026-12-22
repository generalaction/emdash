import { SshConnectionFailure } from '@core/primitives/ssh/api/node/connection-control';

export function transportFailure(cause: string | Error): SshConnectionFailure {
  if (cause instanceof SshConnectionFailure) return cause;
  return typeof cause === 'string'
    ? new SshConnectionFailure('transport', cause)
    : new SshConnectionFailure('transport', cause.message, { cause });
}

/** ssh2 also reports closure to calls on a dead client and outstanding channel opens.
 * A peer's CHANNEL_OPEN_FAILURE (e.g. the daemon socket isn't listening) is not a lost link. */
export function channelFailure(error: unknown): unknown {
  if (
    error instanceof Error &&
    (error.message === 'Not connected' ||
      error.message === 'No response from server' ||
      ('code' in error && (error.code === 'ECONNRESET' || error.code === 'EPIPE')))
  ) {
    return transportFailure(error);
  }
  return error;
}
