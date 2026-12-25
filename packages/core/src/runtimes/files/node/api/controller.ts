import { createController, type Controller } from '@emdash/wire/rpc';
import { filesContract } from '#runtimes/files/api';
import type { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { createFilesProcedures } from './procedures';

export function createFilesController(runtime: FilesRuntime): Controller {
  const contract = filesContract;
  return createController(contract, createFilesProcedures(runtime));
}
