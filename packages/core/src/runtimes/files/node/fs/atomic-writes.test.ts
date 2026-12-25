import { constants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ok } from '@emdash/shared';
import { client, connect, memoryTransportPair, serve, type WireFile } from '@emdash/wire/rpc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filesContract } from '#runtimes/files/api';
import { createFilesController } from '#runtimes/files/node/api/controller';
import { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { runtimeRoot } from '#runtimes/files/node/testing/paths';
import type { IWatchService } from '#services/fs-watch/api';

// The disk fills up halfway through a write: every handle writes half of its data, then fails.
// Kept in its own file because the module mock applies to the whole file.
type Call = (...args: string[]) => Promise<void>;
const disk = vi.hoisted(() => ({
  full: false,
  // Other programs use up whatever space is freed: a file can no longer grow.
  noGrowth: false,
  // What happened to the content of open files, in order.
  calls: [] as string[],
  beforeOpen: null as ((filePath: string, flags: unknown) => Promise<void>) | null,
  beforeWrite: null as Call | null,
  sync: null as Call | null,
  link: null as Call | null,
  rename: null as Call | null,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const noSpace = () =>
    Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await disk.beforeOpen?.(String(args[0]), args[1]);
      const handle = await actual.open(...args);
      const writeFile = handle.writeFile.bind(handle);
      const write = handle.write.bind(handle) as (...input: unknown[]) => Promise<unknown>;
      const sync = handle.sync.bind(handle);
      const truncate = handle.truncate.bind(handle);
      let failed = false;
      return Object.assign(handle, {
        writeFile: async (data: Uint8Array) => {
          await disk.beforeWrite?.();
          if (!disk.full) return writeFile(data);
          await writeFile(data.subarray(0, data.byteLength / 2));
          throw noSpace();
        },
        // Once a write has failed, rewriting the blocks the file already has succeeds.
        write: async (data: Uint8Array, offset: number, length: number, position: number) => {
          disk.calls.push('write');
          if (disk.noGrowth && position + length > (await handle.stat()).size) throw noSpace();
          if (!disk.full || failed) return write(data, offset, length, position);
          failed = true;
          await write(data, offset, Math.floor(length / 2), position);
          throw noSpace();
        },
        sync: async () => {
          disk.calls.push('sync');
          await disk.sync?.();
          await sync();
        },
        truncate: async (length?: number) => {
          disk.calls.push('truncate');
          await truncate(length);
        },
      });
    },
    link: (from: string, to: string) => (disk.link ?? actual.link)(from, to),
    rename: (from: string, to: string) => (disk.rename ?? actual.rename)(from, to),
  };
});

const { O_RDWR, O_WRONLY } = constants;
const OLD = 'old content that must survive\n';
const NEW = 'new content, long enough to be cut in half by a failure\n';
const NO_SPACE = { type: 'io', message: expect.stringMatching(/ENOSPC/u) };
const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

let root: string;
let file: string;
let runtime: FilesRuntime;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'emdash-atomic-writes-')));
  file = path.join(root, 'file.txt');
  runtime = new FilesRuntime({ watcher: noopWatcher(), idleTtlMs: 0 });
});

afterEach(async () => {
  Object.assign(disk, { full: false, noGrowth: false, calls: [], beforeOpen: null });
  Object.assign(disk, { beforeWrite: null, sync: null, link: null, rename: null });
  await runtime.dispose();
  await fs.chmod(root, 0o755);
  await fs.rm(root, { recursive: true, force: true });
});

describe('fs.upload', () => {
  it('leaves nothing behind when a new file cannot be written, so a retry succeeds', async () => {
    disk.full = true;
    expect(await upload(NEW)).toMatchObject({ error: NO_SPACE });
    expect(await entries()).toEqual([]);

    disk.full = false;
    expect(await upload(NEW)).toMatchObject({ success: true });
    expect(await read()).toBe(NEW);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('keeps the old content when an overwrite cannot be written', async () => {
    await fs.writeFile(file, OLD);
    disk.full = true;
    expect(await upload(NEW, true)).toMatchObject({ error: NO_SPACE });
    expect(await read()).toBe(OLD);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('lets only one of several concurrent uploads create the file', async () => {
    const contents = Array.from({ length: 8 }, (_, index) => `upload ${index}\n`);
    const results = await Promise.all(contents.map((content) => upload(content)));
    expect(results.filter((result) => result.success)).toHaveLength(1);
    for (const result of results.filter((candidate) => !candidate.success)) {
      expect(result).toMatchObject({ error: { type: 'already-exists' } });
    }
    expect(await read()).toBe(contents[results.findIndex((result) => result.success)]);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('keeps a file another program creates during the upload', async () => {
    disk.link = async (from, to) => {
      await fs.writeFile(to, 'theirs\n');
      await fs.link(from, to);
    };
    expect(await upload(NEW)).toMatchObject({ error: { type: 'already-exists' } });
    expect(await read()).toBe('theirs\n');
    expect(await entries()).toEqual(['file.txt']);
  });

  it('overwrites a file another program creates during the upload', async () => {
    disk.link = async (from, to) => {
      disk.link = null;
      await fs.writeFile(to, 'theirs\n');
      await fs.link(from, to);
    };
    expect(await upload(NEW, true)).toMatchObject({ success: true });
    expect(await read()).toBe(NEW);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('refuses a directory or symbolic link another program creates during the upload', async () => {
    disk.link = async (from, to) => {
      await fs.mkdir(to);
      await fs.link(from, to);
    };
    expect(await upload(NEW, true)).toMatchObject({ error: { type: 'is-a-directory' } });
    expect(await entries()).toEqual(['file.txt']);
    await fs.rmdir(file);

    const target = path.join(root, 'target.txt');
    await fs.writeFile(target, OLD);
    if (!(await tryLink(target, file))) return;
    await fs.rm(file);
    disk.link = async (from, to) => {
      await fs.symlink(target, to, 'file');
      await fs.link(from, to);
    };
    expect(await upload(NEW, true)).toMatchObject({ error: { type: 'invalid-path' } });
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe(OLD);
    expect(await entries()).toEqual(['file.txt', 'target.txt']);
  });

  it('creates the file when another program removes it just before it is overwritten', async () => {
    await fs.writeFile(file, OLD);
    disk.beforeOpen = async () => {
      disk.beforeOpen = null;
      await fs.rm(file);
    };
    expect(await upload(NEW, true)).toMatchObject({ success: true });
    expect(await read()).toBe(NEW);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('gives up when the file keeps appearing and disappearing', async () => {
    let calls = 0;
    disk.link = async () => {
      calls += 1;
      throw failure('EEXIST');
    };
    expect(await upload(NEW, true)).toMatchObject({ error: { type: 'already-exists' } });
    expect(calls).toBe(3);
    expect(await entries()).toEqual([]);
  });

  it('does not write through a symbolic link that replaces the file', async () => {
    const target = path.join(root, 'target.txt');
    await fs.writeFile(target, OLD);
    await fs.writeFile(file, OLD);
    await fs.link(file, path.join(root, 'other.txt'));
    if (!(await tryLink(target, path.join(root, 'probe'))) || process.platform === 'win32') return;
    let opens = 0;
    disk.beforeOpen = async () => {
      opens += 1;
      if (opens !== 2) return;
      await fs.rm(file);
      await fs.symlink(target, file);
    };
    expect(await upload(NEW, true)).toMatchObject({ success: false });
    expect(opens).toBe(2);
    expect(await fs.readFile(target, 'utf8')).toBe(OLD);
  });

  it('creates files where hard links are not supported', async () => {
    disk.link = async () => {
      throw Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' });
    };
    expect(await upload(NEW)).toMatchObject({ success: true });
    expect(await read()).toBe(NEW);
    expect(await upload(OLD)).toMatchObject({ error: { type: 'already-exists' } });
    expect(await entries()).toEqual(['file.txt']);
  });

  it('removes a direct write that fails where hard links are not supported', async () => {
    disk.link = async () => {
      disk.full = true;
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    };
    expect(await upload(NEW)).toMatchObject({ error: NO_SPACE });
    expect(await entries()).toEqual([]);
  });

  it('refuses directories and symbolic links', async () => {
    await fs.mkdir(file);
    expect(await upload(NEW, true)).toMatchObject({ error: { type: 'is-a-directory' } });
    await fs.rmdir(file);

    const target = path.join(root, 'target.txt');
    await fs.writeFile(target, OLD);
    if (!(await tryLink(target, file))) return;
    expect(await upload(NEW, true)).toMatchObject({ error: { type: 'invalid-path' } });
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe(OLD);
  });

  it('accepts a name as long as the file system allows', async () => {
    file = path.join(root, 'n'.repeat(255));
    expect(await upload(OLD)).toMatchObject({ success: true });
    expect(await upload(NEW, true)).toMatchObject({ success: true });
    expect(await read()).toBe(NEW);
  });
});

describe('fs.writeFile and content writes', () => {
  it('keeps the old content when the new content cannot be written', async () => {
    await fs.writeFile(file, OLD);
    disk.full = true;
    expect(await write(NEW)).toMatchObject({ error: NO_SPACE });
    expect(await read()).toBe(OLD);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('keeps the old content and byte order mark when a content write fails', async () => {
    await fs.writeFile(file, `\uFEFF${OLD}`);
    disk.full = true;
    expect(await writeContent(NEW)).toMatchObject({ error: NO_SPACE });
    expect(await read()).toBe(`\uFEFF${OLD}`);
    expect(await entries()).toEqual(['file.txt']);

    disk.full = false;
    expect(await writeContent(NEW)).toMatchObject({ success: true });
    expect(await read()).toBe(`\uFEFF${NEW}`);
  });

  it('leaves the file untouched on an ETag mismatch', async () => {
    await fs.writeFile(file, OLD);
    const before = await fs.stat(file);
    expect(await write(NEW, 'sha256:stale')).toMatchObject({ error: { type: 'etag-mismatch' } });
    const after = await fs.stat(file);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('keeps an edit another program makes while the new content is being written', async () => {
    await fs.writeFile(file, OLD);
    disk.beforeWrite = () => fs.writeFile(file, 'their edit\n');
    expect(await writeContent(NEW)).toMatchObject({ error: { type: 'etag-mismatch' } });
    expect(await read()).toBe('their edit\n');
    expect(await entries()).toEqual(['file.txt']);
  });

  it('retries on Windows while another program holds the file', async () => {
    await fs.writeFile(file, OLD);
    const { ino } = await fs.stat(file);
    let calls = 0;
    disk.rename = async (from, to) => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      await fs.rename(from, to);
    };
    expect(await onWindows(() => write(NEW))).toMatchObject({ success: true });
    expect(calls).toBe(3);
    expect(await read()).toBe(NEW);
    expect((await fs.stat(file)).ino).not.toBe(ino);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('keeps an edit another program makes between retries on Windows', async () => {
    await fs.writeFile(file, OLD);
    const etag = await currentEtag();
    let calls = 0;
    disk.rename = async (from, to) => {
      calls += 1;
      if (calls > 1) return fs.rename(from, to);
      await fs.writeFile(file, 'their edit\n');
      throw failure('EPERM');
    };
    const result = await onWindows(() => write(NEW, etag));
    expect(result).toMatchObject({ error: { type: 'etag-mismatch' } });
    expect(calls).toBe(1);
    expect(await read()).toBe('their edit\n');
    expect(await entries()).toEqual(['file.txt']);
  });

  it('retries on Windows when the file cannot be checked for edits yet', async () => {
    await fs.writeFile(file, OLD);
    const etag = await currentEtag();
    let refused = 0;
    disk.beforeOpen = async (filePath, flags) => {
      const readOnly = typeof flags === 'number' && (flags & (O_RDWR | O_WRONLY)) === 0;
      if (filePath !== file || !readOnly || refused === 2) return;
      refused += 1;
      throw failure('EBUSY');
    };
    expect(await onWindows(() => write(NEW, etag))).toMatchObject({ success: true });
    expect(refused).toBe(2);
    expect(await read()).toBe(NEW);
    expect(await entries()).toEqual(['file.txt']);
  });

  it('replaces the target of a symbolic link and keeps the link', async () => {
    await fs.mkdir(path.join(root, 'real'));
    const target = path.join(root, 'real/target.txt');
    await fs.writeFile(target, OLD);
    if (!(await tryLink(target, file))) return;
    expect(await write(NEW)).toMatchObject({ success: true });
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, 'utf8')).toBe(NEW);
    expect(await fs.readdir(path.join(root, 'real'))).toEqual(['target.txt']);
  });

  it.each(['done', 'failed'])('keeps hard links together when the write is %s', async (outcome) => {
    const other = path.join(root, 'other.txt');
    await fs.writeFile(file, OLD);
    await fs.link(file, other);
    disk.full = outcome === 'failed';
    const result = await write(NEW);
    expect(result.success).toBe(outcome === 'done');
    expect(await read()).toBe(outcome === 'done' ? NEW : OLD);
    expect(await fs.readFile(other, 'utf8')).toBe(await read());
    expect((await fs.stat(file)).nlink).toBe(2);
    expect(await entries()).toEqual(['file.txt', 'other.txt']);
  });

  it('keeps the space of a longer old content until the new content is on disk', async () => {
    await fs.writeFile(file, OLD.repeat(9));
    await fs.link(file, path.join(root, 'other.txt'));
    disk.sync = async () => {
      disk.sync = null;
      disk.noGrowth = true;
      expect(disk.calls).toEqual(['write', 'sync']);
      throw failure('EIO');
    };
    expect(await write(NEW)).toMatchObject({ error: { type: 'io', message: 'EIO' } });
    expect(await read()).toBe(OLD.repeat(9));
  });

  it('restores a longer old content when shortening the file fails', async () => {
    await fs.writeFile(file, OLD.repeat(9));
    await fs.link(file, path.join(root, 'other.txt'));
    disk.sync = async () => {
      if (!disk.calls.includes('truncate')) return;
      disk.sync = null;
      expect(disk.calls).toEqual(['write', 'sync', 'truncate', 'sync']);
      throw failure('EIO');
    };
    expect(await write(NEW)).toMatchObject({ error: { type: 'io', message: 'EIO' } });
    expect(await read()).toBe(OLD.repeat(9));
  });

  it.each(['done', 'failed'])(
    'writes in place when the file cannot be replaced (%s)',
    async (outcome) => {
      await fs.writeFile(file, OLD);
      disk.rename = async () => {
        disk.full = outcome === 'failed';
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      };
      const { ino } = await fs.stat(file);
      const result = await write(NEW);
      expect(result.success).toBe(outcome === 'done');
      expect(await read()).toBe(outcome === 'done' ? NEW : OLD);
      expect((await fs.stat(file)).ino).toBe(ino);
      expect(await entries()).toEqual(['file.txt']);
    }
  );
});

describe.skipIf(!posixUser)('permissions', () => {
  const save = { upload: () => upload(NEW, true), write: () => write(NEW) };

  it.each(['upload', 'write'] as const)('%s keeps the mode of the file', async (method) => {
    await fs.writeFile(file, OLD);
    for (const mode of [0o755, 0o600, 0o666]) {
      await fs.chmod(file, mode);
      expect(await save[method]()).toMatchObject({ success: true });
      expect((await fs.stat(file)).mode & 0o7777).toBe(mode);
    }
    expect(await read()).toBe(NEW);
  });

  it.each(['upload', 'write'] as const)('%s refuses a read-only file', async (method) => {
    await fs.writeFile(file, OLD);
    await fs.chmod(file, 0o444);
    expect(await save[method]()).toMatchObject({ error: { type: 'permission-denied' } });
    expect(await read()).toBe(OLD);
    expect(await entries()).toEqual(['file.txt']);
  });

  it.each(['a rename', 'a hard link', 'a read-only directory'])(
    'upload overwrites a write-only file (%s)',
    async (situation) => {
      await fs.writeFile(file, OLD.repeat(9));
      if (situation === 'a hard link') await fs.link(file, path.join(root, 'other.txt'));
      await fs.chmod(file, 0o200);
      if (situation === 'a read-only directory') await fs.chmod(root, 0o555);
      const { ino } = await fs.stat(file);

      expect(await write(NEW)).toMatchObject({ error: { type: 'permission-denied' } });
      expect(await upload(NEW, true)).toMatchObject({ success: true });
      const after = await fs.stat(file);
      expect(after.mode & 0o7777).toBe(0o200);
      expect(after.ino === ino).toBe(situation !== 'a rename');
      await fs.chmod(file, 0o600);
      expect(await read()).toBe(NEW);
    }
  );

  it.each(['upload', 'write'] as const)(
    '%s changes a writable file in a read-only directory',
    async (method) => {
      await fs.writeFile(file, `${NEW}${OLD}`);
      await fs.chmod(root, 0o555);
      expect(await save[method]()).toMatchObject({ success: true });
      expect(await read()).toBe(NEW);

      disk.full = true;
      expect(await upload(OLD.repeat(9), true)).toMatchObject({ error: NO_SPACE });
      expect(await read()).toBe(NEW);
    }
  );
});

function upload(content: string, overwrite = false) {
  const bytes = Buffer.from(content);
  const input = { path: runtimeRoot(file), overwrite };
  return runtime.fs.upload(input, { bytes: async () => bytes } as unknown as WireFile);
}

function write(content: string, etag?: string) {
  const precondition = etag ? ({ kind: 'etag', etag } as const) : ({ kind: 'overwrite' } as const);
  return runtime.fs.writeFile({ path: runtimeRoot(file), content, precondition });
}

async function currentEtag(): Promise<string> {
  const result = await runtime.fs.contentEtag({ path: runtimeRoot(file) });
  if (!result.success) throw new Error(result.error.type);
  return result.data.etag;
}

async function onWindows<T>(run: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
}

function failure(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Saves the way the editor does: through the live content model, against the ETag it shows. */
async function writeContent(content: string) {
  const pair = memoryTransportPair();
  const controller = createFilesController(runtime);
  const stop = serve(pair.right, controller);
  try {
    const api = client(filesContract, connect(pair.left));
    const key = { path: runtimeRoot(file) };
    const { data } = await api.content.state(key, 'content').snapshot();
    if (data.kind !== 'text') throw new Error('Expected text content');
    const precondition = { kind: 'etag', etag: data.etag } as const;
    return await api.content.mutate('write', { key, input: { content, precondition } });
  } finally {
    stop();
    controller.dispose?.();
  }
}

const read = () => fs.readFile(file, 'utf8');
const entries = async () => (await fs.readdir(root)).sort();

async function tryLink(target: string, link: string): Promise<boolean> {
  return fs.symlink(target, link, 'file').then(
    () => true,
    () => false
  );
}

function noopWatcher(): IWatchService {
  return {
    watch: () => ({ ready: async () => ok(undefined), release: async () => {} }),
    dispose: async () => {},
  };
}
