import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { client, connect, memoryTransportPair, serve } from '@emdash/wire/rpc';
import { peek } from '@emdash/wire/state';
import { describe, expect, it } from 'vitest';
import { ROOT_RELATIVE_PATH } from '#primitives/path/api';
import { filesContract, listingEntryKey, type FolderListing } from '#runtimes/files/api';
import { createFilesController } from '#runtimes/files/node/api/controller';
import { FilesRuntime } from '#runtimes/files/node/files-runtime';
import { makeRoot, runtimeRoot } from '#runtimes/files/node/testing/paths';
import { SilentWatcher } from '#runtimes/files/node/testing/watchers';
import { FilesAllocationGraph } from './allocation-graph';
import { resolveAbsoluteFileLocation, resolveRootIdentity } from './identity';

// Directory names that are distinct on Linux (and on NTFS) but that Unicode
// normalization (NFC) folds into one string.
const CAFE_NFC = 'caf\u00e9';
const CAFE_NFD = 'cafe\u0301';
const KELVIN_ASCII = 'Kelvin';
const KELVIN_SIGN = '\u212Aelvin';

const DIRECTIONS = [
  { name: 'precomposed project, decomposed sibling', project: CAFE_NFC, sibling: CAFE_NFD },
  { name: 'decomposed project, precomposed sibling', project: CAFE_NFD, sibling: CAFE_NFC },
  { name: 'ASCII K project, Kelvin-sign sibling', project: KELVIN_ASCII, sibling: KELVIN_SIGN },
  { name: 'Kelvin-sign project, ASCII K sibling', project: KELVIN_SIGN, sibling: KELVIN_ASCII },
] as const;

const PROJECT_CSS = 'body { color: green } /* project */\n';
const SIBLING_CSS = 'body { color: red } /* sibling, longer */\n';

type Api = Awaited<ReturnType<typeof makeRuntime>>['api'];
type Operation = { name: string; act: (api: Api, layout: Layout) => Promise<void> };

const OPERATIONS: Operation[] = [
  {
    name: 'readText',
    act: async (api, { project }) => {
      await expect(api.fs.readText({ path: at(project, 'secret.css') })).resolves.toMatchObject({
        success: true,
        data: { content: PROJECT_CSS },
      });
    },
  },
  {
    name: 'readBytes',
    act: async (api, { project }) => {
      const bytes = await api.fs.readBytes({ path: at(project, 'secret.css') });
      if (!bytes.success) throw new Error(`readBytes failed: ${bytes.error.type}`);
      expect(Buffer.from(await bytes.data.bytes()).toString('utf8')).toBe(PROJECT_CSS);
    },
  },
  {
    name: 'stat',
    act: async (api, { project }) => {
      await expect(api.fs.stat({ path: at(project, 'secret.css') })).resolves.toMatchObject({
        success: true,
        data: { size: PROJECT_CSS.length },
      });
    },
  },
  {
    name: 'exists',
    act: async (api, { project }) => {
      await expect(api.fs.exists({ path: at(project, 'only-in-project.txt') })).resolves.toEqual({
        success: true,
        data: { exists: true },
      });
    },
  },
  {
    name: 'listDirectory',
    act: async (api, { project }) => {
      const listed = await api.fs.listDirectory({ path: runtimeRoot(project) });
      if (!listed.success) throw new Error(`listDirectory failed: ${listed.error.type}`);
      expect(listed.data.entries.map((entry) => entry.name)).toContain('only-in-project.txt');
    },
  },
  {
    name: 'writeFile',
    act: async (api, { project }) => {
      await expect(
        api.fs.writeFile({
          path: at(project, 'secret.css'),
          content: 'saved\n',
          precondition: { kind: 'overwrite' },
        })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(project, 'secret.css'), 'utf8')).resolves.toBe('saved\n');
    },
  },
  {
    name: 'createFile',
    act: async (api, { project, sibling }) => {
      await expect(api.fs.createFile({ path: at(project, 'created.txt') })).resolves.toEqual({
        success: true,
        data: undefined,
      });
      await expect(stat(path.join(project, 'created.txt'))).resolves.toBeDefined();
      await expect(stat(path.join(sibling, 'created.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  },
  {
    name: 'delete',
    act: async (api, { project }) => {
      await expect(api.fs.delete({ path: at(project, 'secret.css') })).resolves.toEqual({
        success: true,
        data: undefined,
      });
      await expect(stat(path.join(project, 'secret.css'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  },
  {
    name: 'rename',
    act: async (api, { project, sibling }) => {
      await expect(
        api.fs.rename({ from: at(project, 'secret.css'), to: at(project, 'renamed.css') })
      ).resolves.toEqual({ success: true, data: undefined });
      await expect(readFile(path.join(project, 'renamed.css'), 'utf8')).resolves.toBe(PROJECT_CSS);
      await expect(stat(path.join(sibling, 'renamed.css'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  },
];

/**
 * Why two look-alike names cannot be two directories under the temp directory, or null when they
 * can. Decided by the file system, not the platform: default macOS volumes (APFS, HFS+) store both
 * spellings as one entry, while Linux, case-sensitive APFS and some network mounts keep them apart.
 */
async function lookAlikeCollision(first: string, second: string): Promise<string | null> {
  const probe = await mkdtemp(path.join(tmpdir(), 'emdash-files-names-'));
  try {
    await mkdir(path.join(probe, first));
    const exists = await lstat(path.join(probe, second)).then(
      () => true,
      () => false
    );
    return exists
      ? `this file system treats ${JSON.stringify(first)} and ${JSON.stringify(second)} as one name`
      : null;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
}

const PROBED_DIRECTIONS = await Promise.all(
  DIRECTIONS.map(async (direction) => {
    const collision = await lookAlikeCollision(direction.project, direction.sibling);
    return {
      ...direction,
      collision,
      title: `${direction.name}${collision ? ` (skipped: ${collision})` : ''}`,
    };
  })
);
const CAFE_COLLISION = await lookAlikeCollision(CAFE_NFC, CAFE_NFD);
const SKIPPED_WHERE_FOLDED = CAFE_COLLISION ? ` (skipped: ${CAFE_COLLISION})` : '';
const SKIPPED_WHERE_APART = CAFE_COLLISION
  ? ''
  : ' (skipped: this file system keeps the spellings apart)';

describe('files root identity of look-alike directories', () => {
  for (const { title, project, sibling, collision } of PROBED_DIRECTIONS) {
    describe(title, () => {
      // These cases need the two spellings to be two directories.
      const test = collision ? it.skip : it;

      test('serves the project its own file after a read through a symlink to the sibling', async () => {
        const layout = await makeLayout(project, sibling);
        const { api, dispose } = await makeRuntime();
        try {
          // Refused by the preview's containment check, but primes the runtime.
          await expect(
            api.fs.readText({ path: at(layout.project, 'to-out/secret.css') })
          ).resolves.toMatchObject({ success: true, data: { content: SIBLING_CSS } });

          await expect(
            api.fs.readText({ path: at(layout.project, 'secret.css') })
          ).resolves.toMatchObject({ success: true, data: { content: PROJECT_CSS } });
        } finally {
          await dispose();
        }
      });

      test('serves the project its own file through a relative symlink inside it', async () => {
        const layout = await makeLayout(project, sibling);
        // Windows allows links to files only with an extra permission.
        await symlink('../secret.css', path.join(layout.project, 'sub', 'via-sub.css'));
        const { api, dispose } = await makeRuntime();
        try {
          await expect(
            api.fs.readText({ path: at(layout.project, 'to-out/secret.css') })
          ).resolves.toMatchObject({ success: true, data: { content: SIBLING_CSS } });
          await expect(
            api.fs.readText({ path: at(layout.project, 'sub/via-sub.css') })
          ).resolves.toMatchObject({ success: true, data: { content: PROJECT_CSS } });
        } finally {
          await dispose();
        }
      });

      test.each(OPERATIONS)(
        '$name acts on the project after the sibling root is cached',
        async ({ act }) => {
          const layout = await makeLayout(project, sibling);
          const { api, dispose } = await makeRuntime();
          try {
            // Any operation inside the sibling caches its directory as a root.
            await expect(
              api.fs.stat({ path: at(layout.sibling, 'secret.css') })
            ).resolves.toMatchObject({ success: true, data: { size: SIBLING_CSS.length } });
            await act(api, layout);
            // Whatever the operation was, the sibling's file is untouched.
            await expect(readFile(path.join(layout.sibling, 'secret.css'), 'utf8')).resolves.toBe(
              SIBLING_CSS
            );
          } finally {
            await dispose();
          }
        }
      );

      test('gives workspace roots, live listings and content sessions their own directory', async () => {
        const layout = await makeLayout(project, sibling);
        const graph = new FilesAllocationGraph({ watcher: new SilentWatcher(), idleTtlMs: 10_000 });
        try {
          const siblingRoot = graph.acquireRoot({ root: runtimeRoot(layout.sibling) });
          const projectRoot = graph.acquireRoot({ root: runtimeRoot(layout.project) });
          expect((await siblingRoot.ready()).identity.rootPath).toBe(layout.sibling);
          expect((await projectRoot.ready()).identity.rootPath).toBe(layout.project);

          const siblingListing = graph.acquireListing({
            root: runtimeRoot(layout.sibling),
            path: ROOT_RELATIVE_PATH,
          });
          const projectListing = graph.acquireListing({
            root: runtimeRoot(layout.project),
            path: ROOT_RELATIVE_PATH,
          });
          await siblingListing.ready();
          expect(entryNames(peek((await projectListing.ready()).state))).toContain(
            'only-in-project.txt'
          );

          const siblingContent = graph.acquireContent({ path: at(layout.sibling, 'secret.css') });
          const projectContent = graph.acquireContent({ path: at(layout.project, 'secret.css') });
          await siblingContent.ready();
          expect((await projectContent.ready()).identity.root.rootPath).toBe(layout.project);

          await Promise.all(
            [
              siblingRoot,
              projectRoot,
              siblingListing,
              projectListing,
              siblingContent,
              projectContent,
            ].map((lease) => lease.release())
          );
        } finally {
          await graph.dispose();
        }
      });

      test('resolves the two directories to different root ids', async () => {
        const layout = await makeLayout(project, sibling);
        for (const scope of ['recursive', 'children'] as const) {
          const a = await resolveRootIdentity(runtimeRoot(layout.project), scope);
          const b = await resolveRootIdentity(runtimeRoot(layout.sibling), scope);
          if (!a.success || !b.success) throw new Error('Expected both roots to resolve');
          expect(a.data.rootId).not.toBe(b.data.rootId);
        }
      });
    });
  }
});

describe('files root identity of one directory', () => {
  it('keeps the root id of an ASCII path unchanged', async () => {
    const base = await makeBase();
    const dir = path.join(base, 'plain-project');
    await mkdir(dir);
    await writeFile(path.join(dir, 'a.txt'), 'a');

    const recursive = await resolveRootIdentity(runtimeRoot(dir));
    const location = await resolveAbsoluteFileLocation(runtimeRoot(path.join(dir, 'a.txt')));
    if (!recursive.success || !location.success) throw new Error('Expected resolution');
    const expected =
      process.platform === 'win32' ? undefined : `posix:${dir.split(path.sep).join('/')}`;
    if (expected) {
      expect(recursive.data.rootId).toBe(expected);
      expect(location.data.root.rootId).toBe(`children:${expected}`);
    }
  });

  // On macOS and Windows one directory can be addressed by several spellings
  // (normalization form, case); the OS's canonical path is what makes them one
  // root. A symlink is the stand-in where the file system keeps both spellings
  // apart: two spellings, one directory.
  it.skipIf(CAFE_COLLISION !== null)(
    `gives every spelling of one real directory one root id${SKIPPED_WHERE_FOLDED}`,
    async () => {
      const base = await makeBase();
      const real = path.join(base, CAFE_NFC);
      const alias = path.join(base, CAFE_NFD);
      await mkdir(real);
      await symlink(real, alias, 'junction');
      await writeFile(path.join(real, 'a.txt'), 'a');

      const viaReal = await resolveRootIdentity(runtimeRoot(real));
      const viaAlias = await resolveRootIdentity(runtimeRoot(alias));
      if (!viaReal.success || !viaAlias.success) throw new Error('Expected resolution');
      expect(viaAlias.data.rootId).toBe(viaReal.data.rootId);
      expect(viaAlias.data.rootPath).toBe(real);

      const fileViaAlias = await resolveAbsoluteFileLocation(
        runtimeRoot(path.join(alias, 'a.txt'))
      );
      const fileViaReal = await resolveAbsoluteFileLocation(runtimeRoot(path.join(real, 'a.txt')));
      if (!fileViaAlias.success || !fileViaReal.success) throw new Error('Expected resolution');
      expect(fileViaAlias.data.root.rootId).toBe(fileViaReal.data.root.rootId);
    }
  );

  // Where the file system itself treats the spellings as one name (default macOS volumes),
  // requesting the directory under either spelling must reach one root.
  it.skipIf(CAFE_COLLISION === null)(
    `gives both spellings of a directory one root id where the file system folds them${SKIPPED_WHERE_APART}`,
    async () => {
      const base = await makeBase();
      await mkdir(path.join(base, CAFE_NFC));
      await writeFile(path.join(base, CAFE_NFC, 'a.txt'), 'a');

      for (const scope of ['recursive', 'children'] as const) {
        const composed = await resolveRootIdentity(runtimeRoot(path.join(base, CAFE_NFC)), scope);
        const decomposed = await resolveRootIdentity(runtimeRoot(path.join(base, CAFE_NFD)), scope);
        if (!composed.success || !decomposed.success) throw new Error('Expected resolution');
        expect(decomposed.data.rootId).toBe(composed.data.rootId);
        expect(decomposed.data.rootPath).toBe(composed.data.rootPath);
      }
    }
  );
});

type Layout = { project: string; sibling: string };

async function makeBase(): Promise<string> {
  return makeRoot('emdash-files-rootid-');
}

async function makeLayout(project: string, sibling: string): Promise<Layout> {
  const base = await makeBase();
  const layout = { project: path.join(base, project), sibling: path.join(base, sibling) };
  await mkdir(layout.sibling);
  await writeFile(path.join(layout.sibling, 'secret.css'), SIBLING_CSS);
  await mkdir(path.join(layout.project, 'sub'), { recursive: true });
  await writeFile(path.join(layout.project, 'secret.css'), PROJECT_CSS);
  await writeFile(path.join(layout.project, 'only-in-project.txt'), 'project\n');
  await symlink(layout.sibling, path.join(layout.project, 'to-out'), 'junction');
  // The filesystem keeps the two names apart; otherwise this test proves nothing.
  expect(await realpath(layout.project)).not.toBe(await realpath(layout.sibling));
  return layout;
}

function at(dir: string, relative: string) {
  return runtimeRoot(path.join(dir, ...relative.split('/')));
}

function entryNames(listing: FolderListing): string[] {
  if (listing.status !== 'ready') return [];
  return Object.keys(listing.entries).map((key) => key.slice(listingEntryKey('').length));
}

async function makeRuntime() {
  const runtime = new FilesRuntime({ watcher: new SilentWatcher(), idleTtlMs: 10_000 });
  const pair = memoryTransportPair();
  const controller = createFilesController(runtime);
  const stop = serve(pair.right, controller);
  return {
    api: client(filesContract, connect(pair.left)),
    dispose: async () => {
      stop();
      controller.dispose?.();
      await runtime.dispose();
    },
  };
}
