import type { WritePrecondition } from '@emdash/core/runtimes/files/api';
import { err, ok } from '@emdash/shared';
import { vi } from 'vitest';
import { nativePathFromHost } from '@core/primitives/desktop-runtime/api';
import { filesClientScope } from '@core/services/runtime-broker/node/files';

export const repoPath = '/repo';

type AbsoluteKey = { path: Parameters<typeof nativePathFromHost>[0] };

const etagOf = (content: string) => `etag:${content}`;

/** An in-memory project directory. Every call returns its own files and mocks. */
export function createFs(initialFiles: Record<string, string>) {
  const files = new Map(
    Object.entries(initialFiles).map(([filePath, content]) => [
      filePath.startsWith('/') ? filePath : `${repoPath}/${filePath}`,
      content,
    ])
  );
  const writeText = vi.fn(async (filePath: string, content: string) => {
    files.set(filePath, content);
    return ok({ bytesWritten: Buffer.byteLength(content) });
  });
  const scope = filesClientScope(
    {
      fs: {
        exists: async ({ path }: AbsoluteKey) =>
          ok({ exists: files.has(nativePathFromHost(path)) }),
        readText: vi.fn(async ({ path }: AbsoluteKey) => {
          const filePath = nativePathFromHost(path);
          const content = files.get(filePath);
          if (content === undefined) return err({ type: 'not-found' as const, path: filePath });
          return ok({
            content,
            truncated: false,
            totalSize: Buffer.byteLength(content),
            etag: etagOf(content),
          });
        }),
        // Like a real host: writing needs an existing file, uploading without overwrite a missing one.
        upload: vi.fn(
          async (
            { path, overwrite }: AbsoluteKey & { overwrite?: boolean },
            file: { source: AsyncIterable<Uint8Array> }
          ) => {
            const filePath = nativePathFromHost(path);
            const chunks: Uint8Array[] = [];
            for await (const chunk of file.source) chunks.push(chunk);
            if (files.has(filePath) && !overwrite) {
              return err({ type: 'already-exists' as const, path: filePath });
            }
            return writeText(filePath, Buffer.concat(chunks).toString('utf8'));
          }
        ),
        writeFile: vi.fn(
          async ({
            path,
            content,
            precondition,
          }: AbsoluteKey & { content: string; precondition: WritePrecondition }) => {
            const filePath = nativePathFromHost(path);
            const current = files.get(filePath);
            if (current === undefined) return err({ type: 'not-found' as const, path: filePath });
            if (precondition.kind === 'etag' && precondition.etag !== etagOf(current)) {
              return err({
                type: 'etag-mismatch' as const,
                path: filePath,
                expected: precondition.etag,
                actual: etagOf(current),
              });
            }
            await writeText(filePath, content);
            return ok(undefined);
          }
        ),
      },
    } as never,
    repoPath
  );
  return Object.assign(scope, {
    writeText,
    content(filePath: string) {
      return files.get(filePath) ?? files.get(`${repoPath}/${filePath}`);
    },
  });
}
