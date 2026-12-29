/**
 * Strip leading/trailing whitespace and path separators, however they are interleaved, so
 * `${prefix}/${branch}` stays a valid ref. Idempotent: callers normalize on write and on read.
 */
export function normalizeBranchPrefix(prefix: string): string {
  return prefix.replace(/^[\s/]+|[\s/]+$/g, '');
}
