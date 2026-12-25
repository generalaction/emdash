import type {
  ReadTextFileRequest,
  ReadTextFileResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import type { AcpProcessHost } from '#runtimes/acp/api/transport';
import { readTextFile, writeTextFile } from './fs-text';

type FsHost = Pick<AcpProcessHost, 'fs'>;

export class FsPort {
  constructor(private readonly host: FsHost) {}

  async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
    const content = await readTextFile(this.host.fs, params.path);
    if (params.line == null && params.limit == null) return { content };
    const start = Math.max(0, (params.line ?? 1) - 1);
    const lines = content.split('\n');
    const selected =
      params.limit == null
        ? lines.slice(start)
        : lines.slice(start, start + Math.max(0, params.limit));
    return { content: selected.join('\n') };
  }

  async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
    await writeTextFile(this.host.fs, params.path, params.content);
    return {};
  }
}
