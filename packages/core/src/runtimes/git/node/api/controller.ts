import { createController, type Controller } from '@emdash/wire/rpc';
import { gitContract } from '#runtimes/git/api';
import type { GitRuntime } from '#runtimes/git/node/git-runtime';
import { createGitProcedures } from './procedures';

export function createGitController(runtime: GitRuntime): Controller {
  return createController(gitContract, createGitProcedures(runtime, gitContract));
}
