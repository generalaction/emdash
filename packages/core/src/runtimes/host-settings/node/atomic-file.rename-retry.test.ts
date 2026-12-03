import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileAtomically } from './atomic-file';

// The save on Windows (not in the CI matrix): `writeFileAtomically` takes `rename` from
// node:fs/promises and the platform from `process.platform` at call time, so both are replaced
// here. Kept in its own file because the module mock applies to the whole file.
const plan = vi.hoisted(() => ({ failures: 0, calls: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      plan.calls += 1;
      if (plan.calls <= plan.failures) {
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), {
          code: 'EPERM',
        });
      }
      return actual.rename(from, to);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let root: string;
let file: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'atomic-file-retry-'));
  file = path.join(root, 'host-settings.json');
  await fs.writeFile(file, 'old');
  plan.calls = 0;
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});

afterEach(async () => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', platform);
  await fs.rm(root, { recursive: true, force: true });
});

function treatAs(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...platform, value });
}

/** Runs the save to completion, firing the retry delays without waiting for them. */
async function save(): Promise<unknown> {
  let settled: { error: unknown } | null = null;
  void writeFileAtomically(file, 'new').then(
    () => (settled = { error: null }),
    (error: unknown) => (settled = { error })
  );
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return (settled as { error: unknown }).error;
}

const leftovers = async () =>
  (await fs.readdir(root)).filter((name) => name !== 'host-settings.json');

describe('writeFileAtomically on Windows while another program holds the file', () => {
  it('retries the rename and saves', async () => {
    treatAs('win32');
    plan.failures = 2;

    expect(await save()).toBeNull();
    expect(plan.calls).toBe(3);
    expect(await fs.readFile(file, 'utf8')).toBe('new');
    expect(await leftovers()).toEqual([]);
  });

  it('gives up with the rename error, keeps the old content and leaves no temporary file', async () => {
    treatAs('win32');
    plan.failures = Number.POSITIVE_INFINITY;

    expect(await save()).toMatchObject({ code: 'EPERM' });
    expect(plan.calls).toBe(5);
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await leftovers()).toEqual([]);
  });

  it('does not retry on other platforms', async () => {
    treatAs('linux');
    plan.failures = 1;

    expect(await save()).toMatchObject({ code: 'EPERM' });
    expect(plan.calls).toBe(1);
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await leftovers()).toEqual([]);
  });
});
