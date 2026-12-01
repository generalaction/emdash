import { gitFailure } from '#runtimes/git/node/exec/errors';
import type { BoundExec } from '#services/exec/api';

const HIDDEN_PR_REF = /^refs\/emdash\/pr\/[1-9][0-9]*\/head$/;

export async function deleteHiddenPrRef(exec: BoundExec, ref: string): Promise<boolean> {
  if (!HIDDEN_PR_REF.test(ref)) throw new Error(`Invalid hidden PR ref: ${ref}`);
  try {
    await exec.exec(['show-ref', '--verify', '--quiet', ref]);
  } catch (error) {
    if (gitFailure(error).exitCode === 1) return false;
    throw error;
  }
  await exec.exec(['update-ref', '-d', ref]);
  return true;
}
