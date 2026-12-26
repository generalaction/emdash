import { createController, type Controller } from '@emdash/wire/rpc';
import { fileSearchContract } from '#runtimes/file-search/api';
import { createFileSearchProcedures, type FileSearchRuntimeApi } from './procedures';

export function createFileSearchController(runtime: FileSearchRuntimeApi): Controller {
  return createController(fileSearchContract, createFileSearchProcedures(runtime));
}
