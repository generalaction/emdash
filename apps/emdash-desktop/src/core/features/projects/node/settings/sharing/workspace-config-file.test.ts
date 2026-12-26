import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { filesContract } from '@emdash/core/runtimes/files/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- writes through a real files runtime over a test Wire connection, as a host serves it
import { createFilesController, FilesRuntime } from '@emdash/core/runtimes/files/node';
import { ok } from '@emdash/shared';
import { createTestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectProvider } from '@core/features/projects/api/node/project-provider';
import { filesClientScope, type FilesClientScope } from '@core/services/runtime-broker/node/files';
import {
  migrateProjectConfigFromProvider,
  type ProjectConfigMigrationWriter,
} from './config-migration';
import { shareProjectSettingsToConfig } from './share-project-settings-to-config';

const CONFLICT = 'File changed since it was read: .emdash.json';
const OTHER_EDIT = '{"preservePatterns":["other-edit"]}';
const canRestrictFolders = process.platform !== 'win32' && process.getuid?.() !== 0;

// Real files on disk behind the real files runtime and its wire; nothing about the host is faked.
describe('writing .emdash.json on a host', () => {
  const cleanups: (() => unknown)[] = [];
  let repoPath: string;
  let configPath: string;
  let files: FilesClientScope;
  /** Runs right before the named call reaches the host. */
  let before: { upload?: () => Promise<unknown>; writeFile?: () => Promise<unknown> };
  let dropEtag: boolean;

  beforeEach(async () => {
    repoPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-config-write-')));
    cleanups.push(() => fs.rm(repoPath, { recursive: true, force: true, maxRetries: 10 }));
    configPath = path.join(repoPath, '.emdash.json');
    before = {};
    dropEtag = false;

    const runtime = new FilesRuntime();
    cleanups.push(() => runtime.dispose());
    const wire = createTestWire(filesContract, createFilesController(runtime));
    cleanups.push(() => wire.dispose());
    const host = wire.client.fs;
    const client = {
      fs: {
        exists: (key: Parameters<typeof host.exists>[0]) => host.exists(key),
        readText: async (key: Parameters<typeof host.readText>[0]) => {
          const read = await host.readText(key);
          return read.success && dropEtag ? ok({ ...read.data, etag: undefined }) : read;
        },
        upload: async (...args: Parameters<typeof host.upload>) => {
          await before.upload?.();
          return host.upload(...args);
        },
        writeFile: async (...args: Parameters<typeof host.writeFile>) => {
          await before.writeFile?.();
          return host.writeFile(...args);
        },
      },
    };
    files = filesClientScope(client as never, repoPath);
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  const content = () => fs.readFile(configPath, 'utf8').catch(() => null);
  const otherEdit = () => fs.writeFile(configPath, OTHER_EDIT);
  const lockFolder = async () => {
    await fs.chmod(repoPath, 0o500);
    cleanups.push(() => fs.chmod(repoPath, 0o700));
  };
  const loseConnection = () => {
    before.upload = before.writeFile = async () => {
      throw new Error('connection lost');
    };
  };
  const failed = (message: string) => ({
    success: false,
    error: { type: 'write-config-failed', message: expect.stringContaining(message) },
  });

  describe('sharing settings', () => {
    const share = () =>
      shareProjectSettingsToConfig(
        { type: 'project', label: 'Project', path: repoPath, files, configPath },
        ['scripts.setup'],
        { scripts: { setup: 'pnpm install' } }
      );

    it('creates a missing file', async () => {
      expect(await share()).toMatchObject({ success: true });
      expect(await content()).toBe(
        `${JSON.stringify({ scripts: { setup: 'pnpm install' } }, null, 2)}\n`
      );
    });

    it('merges into an existing file', async () => {
      await otherEdit();
      expect(await share()).toMatchObject({ success: true });
      expect(JSON.parse((await content())!)).toEqual({
        preservePatterns: ['other-edit'],
        scripts: { setup: 'pnpm install' },
      });
    });

    it('merges into a file that starts with a byte order mark', async () => {
      await fs.writeFile(configPath, `\uFEFF${OTHER_EDIT}`);
      expect(await share()).toMatchObject({ success: true });
      expect(JSON.parse((await content())!)).toEqual({
        preservePatterns: ['other-edit'],
        scripts: { setup: 'pnpm install' },
      });
    });

    it('keeps a file created since the check', async () => {
      before.upload = otherEdit;
      expect(await share()).toMatchObject(failed('already-exists'));
      expect(await content()).toBe(OTHER_EDIT);
    });

    it('keeps an edit made since the read', async () => {
      await fs.writeFile(configPath, '{"preservePatterns":["first-edit"]}');
      before.writeFile = otherEdit;
      expect(await share()).toMatchObject(failed(CONFLICT));
      expect(await content()).toBe(OTHER_EDIT);
    });

    it('does not bring back a file deleted since the read', async () => {
      await otherEdit();
      before.writeFile = () => fs.rm(configPath);
      expect(await share()).toMatchObject(failed('not-found'));
      expect(await content()).toBeNull();
    });

    it.skipIf(!canRestrictFolders)('leaves no file behind when it cannot create one', async () => {
      await lockFolder();
      expect(await share()).toMatchObject(failed('permission-denied'));
      expect(await fs.readdir(repoPath)).toEqual([]);
    });

    it('leaves no file behind when the write does not reach the host', async () => {
      loseConnection();
      expect(await share()).toMatchObject(failed('connection lost'));
      expect(await fs.readdir(repoPath)).toEqual([]);
    });

    it.each([
      ['too large to read whole', JSON.stringify({ note: 'x'.repeat(300 * 1024) }), 'truncated'],
      ['binary', '{"preservePatterns":["\0"]}', 'not a text file'],
    ])('leaves a file that is %s alone', async (_, existing, message) => {
      await fs.writeFile(configPath, existing);
      expect(await share()).toMatchObject(failed(message));
      expect(await content()).toBe(existing);
    });

    it('leaves a file alone when the host reports no version for it', async () => {
      await otherEdit();
      dropEtag = true;
      expect(await share()).toMatchObject(failed('version is unknown'));
      expect(await content()).toBe(OTHER_EDIT);
    });

    it.skipIf(process.platform === 'win32')('does not create the target of a link', async () => {
      const target = path.join(repoPath, 'elsewhere.json');
      await fs.symlink(target, configPath);
      expect(await share()).toMatchObject(failed('symbolic link'));
      await expect(fs.access(target)).rejects.toThrow();
      expect(await fs.readlink(configPath)).toBe(target);
    });
  });

  describe('importing another tool’s settings', () => {
    const clearPersonalFields = vi.fn<ProjectConfigMigrationWriter['clearPersonalFields']>(
      async () => ok()
    );

    beforeEach(async () => {
      clearPersonalFields.mockClear();
      await fs.writeFile(
        path.join(repoPath, 'conductor.json'),
        JSON.stringify({ scripts: { setup: 'pnpm install' } })
      );
    });

    const importShared = () =>
      migrateProjectConfigFromProvider(
        {
          files,
          resolveProjectPath: (relative: string) => path.join(repoPath, relative),
        } as unknown as ProjectProvider,
        {
          provider: 'conductor',
          destination: 'shared',
          reviewedCommands: { setup: 'pnpm install' },
        },
        { patchPersonalConfig: async () => ok(), clearPersonalFields }
      );

    it('creates the file and clears the personal fields it replaces', async () => {
      expect(await importShared()).toMatchObject({ success: true });
      expect(await content()).toBe(
        `${JSON.stringify({ scripts: { setup: 'pnpm install' } }, null, 2)}\n`
      );
      expect(clearPersonalFields).toHaveBeenCalledWith(['scripts.setup']);
    });

    it('refuses when the file is already there', async () => {
      await otherEdit();
      expect(await importShared()).toMatchObject(failed('.emdash.json already exists.'));
      expect(await content()).toBe(OTHER_EDIT);
      expect(clearPersonalFields).not.toHaveBeenCalled();
    });

    it('keeps a file created since the check', async () => {
      before.upload = otherEdit;
      expect(await importShared()).toMatchObject(failed('already-exists'));
      expect(await content()).toBe(OTHER_EDIT);
      expect(clearPersonalFields).not.toHaveBeenCalled();
    });

    it('can be retried after the write did not reach the host', async () => {
      loseConnection();
      expect(await importShared()).toMatchObject(failed('connection lost'));
      expect(await fs.readdir(repoPath)).toEqual(['conductor.json']);
      expect(clearPersonalFields).not.toHaveBeenCalled();

      before = {};
      expect(await importShared()).toMatchObject({ success: true });
    });

    it.skipIf(!canRestrictFolders)('can be retried after the folder was read-only', async () => {
      await lockFolder();
      expect(await importShared()).toMatchObject(failed('permission-denied'));
      expect(await fs.readdir(repoPath)).toEqual(['conductor.json']);
      expect(clearPersonalFields).not.toHaveBeenCalled();

      await fs.chmod(repoPath, 0o700);
      expect(await importShared()).toMatchObject({ success: true });
    });
  });
});
