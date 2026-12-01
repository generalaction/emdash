import type { BoundExec } from '#services/exec/api';

const HIDDEN_PR_REF = /^refs\/emdash\/pr\/[1-9][0-9]*\/head$/;

export function hiddenPrRef(prNumber: number): string {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid hidden PR number: ${prNumber}`);
  }
  const ref = `refs/emdash/pr/${prNumber}/head`;
  if (!HIDDEN_PR_REF.test(ref)) throw new Error(`Invalid hidden PR ref: ${ref}`);
  return ref;
}

export async function deleteHiddenPrRef(exec: BoundExec, prNumber: number): Promise<void> {
  const ref = hiddenPrRef(prNumber);
  await exec.exec(['update-ref', '-d', ref]);
}
