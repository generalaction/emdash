import type { BoundExec } from '#services/exec/api';

const HIDDEN_PR_REF = /^refs\/emdash\/pr\/[1-9][0-9]*\/head$/;

export async function deleteHiddenPrRef(exec: BoundExec, ref: string): Promise<void> {
  if (!HIDDEN_PR_REF.test(ref)) throw new Error(`Invalid hidden PR ref: ${ref}`);
  await exec.exec(['update-ref', '-d', ref]);
}
