import type { ContractImpl } from '@emdash/wire/rpc';
import { filesContract, type FilesContract } from '#runtimes/files/api';
import type { FilesRuntime } from '#runtimes/files/node/files-runtime';

export type FilesProcedures = ContractImpl<FilesContract>;

export function createFilesProcedures(
  runtime: FilesRuntime,
  contract: FilesContract = filesContract
): FilesProcedures {
  return {
    getHomeDir: () => runtime.getHomeDir(),
    fs: {
      stat: (input) => runtime.fs.stat(input),
      exists: (input) => runtime.fs.exists(input),
      realPath: (input) => runtime.fs.realPath(input),
      readText: (input, meta) => runtime.fs.readText(input, meta.signal),
      contentEtag: (input, meta) => runtime.fs.contentEtag(input, meta.signal),
      readBytes: (input, meta) => runtime.fs.readBytes(input, meta.signal),
      upload: (input, file) => runtime.fs.upload(input, file),
      enumerate: {
        run: (input, context) => runtime.fs.enumerate(input, context),
      },
      createFile: (input) => runtime.fs.createFile(input),
      createDirectory: (input) => runtime.fs.createDirectory(input),
      writeFile: (input) => runtime.fs.writeFile(input),
      rename: (input) => runtime.fs.rename(input),
      move: (input) => runtime.fs.move(input),
      copy: (input) => runtime.fs.copy(input),
      delete: (input) => runtime.fs.delete(input),
      listDirectory: (input) => runtime.fs.listDirectory(input),
    },
    listing: runtime.listing.modelHost(contract.listing),
    content: runtime.content.modelHost(contract.content),
  };
}
