import { encodeResourceUri, type HostFileRef } from '@emdash/core/primitives/path/api';
import { createScope } from '@emdash/shared/concurrency';
import { observe, pin, remote } from '@emdash/wire/state';
import { filesWireContract, type FilesContentModel } from '../contract';
import { getFilesClient } from './client';

/**
 * Watches a file's disk content and invokes `onChange` with every snapshot.
 * Intended for config-file watchers (e.g. `.emdash.json`), not open editors —
 * editor tabs acquire interest through OpenFileStore instead.
 */
export async function watchFileContent(
  ref: HostFileRef,
  onChange: (content: FilesContentModel) => void
): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};
  const client = await getFilesClient();
  const uri = encodeResourceUri(ref);
  const scope = createScope({ label: `watch-file-content:${uri}` });
  const contentRemote = remote(filesWireContract.content, client.content, { scope, lingerMs: 0 });
  const model = contentRemote({ uri, source: 'disk' });
  pin(scope, [model.states.content]);
  observe(
    model.states.content,
    (current) => {
      if (current.value) onChange(current.value);
    },
    { scope }
  );
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    void (async () => {
      try {
        await contentRemote.dispose();
      } finally {
        await scope.dispose();
      }
    })();
  };
}

/**
 * The largest image a preview reads in full. A read that names no limit gets the files
 * runtime's 200 KiB default, which is sized for text. 10 MiB matches the limit on blobs
 * downloaded from git, so both sides of an image diff allow the same size.
 */
export const MAX_IMAGE_PREVIEW_BYTES = 10 * 1024 * 1024;

/**
 * Reads an image file's bytes and returns them as a data URL for previews. An image above
 * {@link MAX_IMAGE_PREVIEW_BYTES} comes back `truncated`.
 */
export async function readImageFile(ref: HostFileRef, options?: { signal?: AbortSignal }) {
  const signal = options?.signal;
  const client = await getFilesClient();
  const result = await client.fs.readBytes(
    { uri: encodeResourceUri(ref), options: { maxBytes: MAX_IMAGE_PREVIEW_BYTES } },
    { signal }
  );
  if (!result.success) return result;
  if (signal?.aborted) {
    result.data.cancel();
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  const onAbort = () => result.data.cancel();
  signal?.addEventListener('abort', onAbort, { once: true });
  let bytes: Uint8Array;
  try {
    bytes = await result.data.bytes();
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (signal?.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const dataUrl = await blobToDataUrl(new Blob([buffer], { type: result.data.meta.mimeType }));
  return {
    success: true as const,
    data: {
      dataUrl,
      mimeType: result.data.meta.mimeType,
      size: result.data.meta.totalSize,
      truncated: result.data.meta.truncated,
    },
  };
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(String(reader.result)), { once: true });
    reader.addEventListener('error', () => reject(reader.error ?? new Error('Image read failed')), {
      once: true,
    });
    reader.readAsDataURL(blob);
  });
}
