import { WireError } from '@emdash/wire/rpc';

/**
 * A call the connected Host's version does not support, refused before anything was sent.
 * Repeating it cannot succeed; the message tells the user what to update.
 */
export function isContractMismatch(error: unknown): error is WireError {
  return error instanceof WireError && error.code === 'CONTRACT_MISMATCH';
}
