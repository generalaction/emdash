/**
 * Model-based property of the local plugin filesystem (agent config files: hooks, MCP servers,
 * workspace trust), for every sequence of writes, reads and deletes, where any write may fail
 * part-way through (disk full, a crash between writing and renaming):
 * - a read returns exactly the last content written successfully, or null when there is none;
 * - a failed write leaves the previous content whole and no temporary file behind;
 * - reading a path that is not a missing file (a directory) fails instead of reading as empty;
 * - a path that escapes the root is refused and touches nothing outside it.
 *
 * Guards (each fails with the defect put back; the fix was in the desktop's plugin-fs.ts, since
 * moved here):
 * - 9b5fb1cba7 (#2744) config files were written in place, so a failed write left them truncated
 * - 9b5fb1cba7 (#2744) every read error (not only a missing file) read as an empty config
 */
import { mkdirSync, mkdtempSync, promises, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createLocalPluginFs } from './local-plugin-fs';

const PATHS = ['settings.json', 'hooks/emdash.json'];
const DIRECTORY = 'hooks';
const ESCAPES = ['../outside.json', 'a/../../outside.json'];

type Model = Map<string, string>;
type Real = { root: string; fs: ReturnType<typeof createLocalPluginFs>; fail: { next: boolean } };

const realWriteFile = promises.writeFile.bind(promises);
const parent = mkdtempSync(join(tmpdir(), 'plugin-fs-property-'));

afterEach(() => vi.restoreAllMocks());
afterAll(() => rmSync(parent, { recursive: true, force: true }));

/** Every file under `dir`, relative to it. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .sort();
}

class Write implements fc.AsyncCommand<Model, Real> {
  constructor(
    readonly path: string,
    readonly content: string,
    readonly fails: boolean
  ) {}
  check = () => true;
  async run(model: Model, real: Real) {
    real.fail.next = this.fails;
    const result = await real.fs.write(this.path, this.content).then(
      () => 'ok',
      () => 'failed'
    );
    expect(result).toBe(this.fails ? 'failed' : 'ok');
    if (!this.fails) model.set(this.path, this.content);
    expect(await real.fs.read(this.path)).toBe(model.get(this.path) ?? null);
    if (this.fails) {
      expect(filesUnder(real.root).filter((file) => file.endsWith('.tmp'))).toEqual([]);
    }
  }
  toString = () =>
    `write(${this.path}, ${JSON.stringify(this.content)}${this.fails ? ', fails' : ''})`;
}

class Read implements fc.AsyncCommand<Model, Real> {
  constructor(readonly path: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    expect(await real.fs.read(this.path)).toBe(model.get(this.path) ?? null);
  }
  toString = () => `read(${this.path})`;
}

class Delete implements fc.AsyncCommand<Model, Real> {
  constructor(readonly path: string) {}
  check = () => true;
  async run(model: Model, real: Real) {
    await real.fs.delete(this.path);
    model.delete(this.path);
  }
  toString = () => `delete(${this.path})`;
}

class ReadDirectory implements fc.AsyncCommand<Model, Real> {
  check = (model: Readonly<Model>) => model.has('hooks/emdash.json');
  async run(_model: Model, real: Real) {
    await expect(real.fs.read(DIRECTORY)).rejects.toThrow();
  }
  toString = () => `read(${DIRECTORY}/)`;
}

class Escape implements fc.AsyncCommand<Model, Real> {
  constructor(readonly path: string) {}
  check = () => true;
  async run(_model: Model, real: Real) {
    const before = filesUnder(parent);
    await expect(real.fs.write(this.path, 'x')).rejects.toThrow();
    await expect(real.fs.read(this.path)).rejects.toThrow();
    expect(filesUnder(parent)).toEqual(before);
  }
  toString = () => `escape(${this.path})`;
}

const path = fc.constantFrom(...PATHS);
const content = fc.string({ minLength: 1, maxLength: 40 });
const commands = [
  fc.tuple(path, content, fc.boolean()).map(([p, c, f]) => new Write(p, c, f)),
  path.map((p) => new Read(p)),
  path.map((p) => new Delete(p)),
  fc.constant(new ReadDirectory()),
  fc.constantFrom(...ESCAPES).map((p) => new Escape(p)),
];

/** The slow-property timeout from the testing workflow: it scales with the run count. */
const TIMEOUT = Math.max(
  15_000,
  (process.platform === 'win32' ? 250 : 30) * (fc.readConfigureGlobal().numRuns ?? 100)
);

describe('local plugin fs', () => {
  it(
    'matches a map of last successful writes, whatever writes fail',
    { timeout: TIMEOUT },
    async () => {
      let runs = 0;
      await fc.assert(
        fc.asyncProperty(fc.commands(commands, { maxCommands: 8 }), async (cmds) => {
          const root = join(parent, `run-${runs++}`);
          mkdirSync(root);
          const fail = { next: false };
          // A failing write stops after half its content, as a full disk or a crash would.
          vi.spyOn(promises, 'writeFile').mockImplementation(async (file, data, options) => {
            if (!fail.next) return realWriteFile(file, data, options);
            fail.next = false;
            await realWriteFile(file, String(data).slice(0, String(data).length >> 1), options);
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
          });
          await fc.asyncModelRun(
            () => ({ model: new Map(), real: { root, fs: createLocalPluginFs(root), fail } }),
            cmds
          );
          vi.restoreAllMocks();
        }),
        { interruptAfterTimeLimit: 0.8 * TIMEOUT, markInterruptAsFailure: true }
      );
    }
  );
});

describe('removeLink', () => {
  it('removes a link itself and refuses a real directory', async () => {
    const root = mkdtempSync(join(parent, 'links-'));
    const fs = createLocalPluginFs(root);
    mkdirSync(join(root, 'target'));
    await promises.writeFile(join(root, 'target', 'SKILL.md'), 'kept');
    await fs.symlink!(join(root, 'target'), 'skills/link');
    await fs.removeLink!('skills/link');
    expect(await fs.readlink!('skills/link')).toBeNull();
    expect(await fs.exists('skills/link')).toBe(false);
    expect(await fs.read('target/SKILL.md')).toBe('kept');
    await expect(fs.removeLink!('target')).rejects.toThrow();
    expect(await fs.read('target/SKILL.md')).toBe('kept');
  });
});

describe('readdir', () => {
  it('lists a folder and throws, unlike list, for a missing path or a file', async () => {
    const root = mkdtempSync(join(parent, 'readdir-'));
    const fs = createLocalPluginFs(root);
    mkdirSync(join(root, 'store', 'a'), { recursive: true });
    await promises.writeFile(join(root, 'file'), 'x');
    expect(await fs.readdir!('store')).toEqual(['a']);
    await expect(fs.readdir!('missing')).rejects.toThrow();
    await expect(fs.readdir!('file')).rejects.toThrow();
    expect(await fs.list('missing')).toEqual([]);
  });
});

describe('removeLink on a junction Windows cannot unlink', () => {
  const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

  it('removes it with rmdir when lstat cannot see it (a junction to a network path)', async () => {
    const root = mkdtempSync(join(parent, 'junction-'));
    const fs = createLocalPluginFs(root);
    vi.spyOn(promises, 'unlink').mockRejectedValue(eperm());
    vi.spyOn(promises, 'lstat').mockRejectedValue(enoent());
    const rmdir = vi.spyOn(promises, 'rmdir').mockResolvedValue(undefined);
    await fs.removeLink!('skills/broken');
    expect(rmdir).toHaveBeenCalledWith(join(root, 'skills', 'broken'));
    expect(rmdir.mock.calls[0]).toHaveLength(1);
  });

  it('never removes a real directory, and reports the unlink error', async () => {
    const root = mkdtempSync(join(parent, 'junction-'));
    mkdirSync(join(root, 'skills', 'real'), { recursive: true });
    const fs = createLocalPluginFs(root);
    vi.spyOn(promises, 'unlink').mockRejectedValue(eperm());
    const rmdir = vi.spyOn(promises, 'rmdir');
    await expect(fs.removeLink!('skills/real')).rejects.toMatchObject({ code: 'EPERM' });
    expect(rmdir).not.toHaveBeenCalled();
    expect(readdirSync(join(root, 'skills'))).toEqual(['real']);
  });

  it('reports the unlink error when rmdir fails too', async () => {
    const root = mkdtempSync(join(parent, 'junction-'));
    const fs = createLocalPluginFs(root);
    vi.spyOn(promises, 'unlink').mockRejectedValue(eperm());
    vi.spyOn(promises, 'lstat').mockRejectedValue(enoent());
    vi.spyOn(promises, 'rmdir').mockRejectedValue(enoent());
    await expect(fs.removeLink!('skills/gone')).rejects.toMatchObject({ code: 'EPERM' });
  });

  it.each(['EACCES', 'EPERM'] as const)('does not rmdir when lstat fails with %s', async (code) => {
    const root = mkdtempSync(join(parent, 'junction-'));
    const fs = createLocalPluginFs(root);
    const unlinkError = Object.assign(new Error(code), { code });
    vi.spyOn(promises, 'unlink').mockRejectedValue(unlinkError);
    vi.spyOn(promises, 'lstat').mockRejectedValue(Object.assign(new Error(code), { code }));
    const rmdir = vi.spyOn(promises, 'rmdir');
    await expect(fs.removeLink!('skills/blocked')).rejects.toMatchObject({ code });
    expect(rmdir).not.toHaveBeenCalled();
  });
});
