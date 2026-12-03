import { WireError } from '@emdash/wire/rpc';

export const TOO_LARGE_TO_TRANSFER = 'This file is too large to transfer in one piece.';

/** A call whose request or reply would not fit one Wire frame (remote hosts only). */
export function isTooLargeToTransfer(error: unknown): boolean {
  return error instanceof WireError && error.code === 'TOO_LARGE';
}
