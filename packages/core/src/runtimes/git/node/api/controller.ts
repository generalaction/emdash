import { createController, type Controller } from '@emdash/wire/rpc';
import { gitContract } from '#runtimes/git/api';
import type { GitRuntime } from '#runtimes/git/node/git-runtime';
import { createGitProcedures } from './procedures';

export type GitControllerOptions = {
  contract?: typeof gitContract;
};

export function createGitController(
  runtime: GitRuntime,
  options: GitControllerOptions = {}
): Controller {
  const contract = options.contract ?? gitContract;
  return createController(contract, createGitProcedures(runtime, contract));
}
