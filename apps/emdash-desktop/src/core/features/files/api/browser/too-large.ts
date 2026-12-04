import { WireError } from '@emdash/wire/rpc';

export const TOO_LARGE_TO_TRANSFER = 'This file is too large to transfer in one piece.';

/** A call whose request or reply would not fit one Wire frame (remote hosts only). */
export function isTooLargeToTransfer(error: unknown): boolean {
  return error instanceof WireError && error.code === 'TOO_LARGE';
}

/** What Copy file says when reading the file failed. */
export function copyFailureDescription(error: unknown): string {
  if (isTooLargeToTransfer(error)) return 'File is too large to copy.';
  return error instanceof Error ? error.message : 'The file could not be copied.';
}
