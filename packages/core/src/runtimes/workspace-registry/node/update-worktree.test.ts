import { expect, it, vi } from 'vitest';
import { ExecError } from '#services/exec/api';
import { createRegistryGitContext } from './git-context';
import { executeUpdateWorktree } from './update-worktree';

const head = 'a'.repeat(40);
const first = 'b'.repeat(40);
const latest = 'c'.repeat(40);
const mismatch = `error: cannot lock ref 'refs/remotes/origin/topic': is at ${first} but expected ${head}`;
const incorrectOldValue =
  'error: fetching ref refs/remotes/origin/topic failed: incorrect old value provided';
const failure = (stderr: string, code: number | null = 1) =>
  new ExecError('git', ['fetch'], code, '', stderr);

function setup() {
  const git = createRegistryGitContext();
  const bound = git.exec('/worktree');
  const exec = vi.spyOn(bound, 'exec').mockResolvedValue({ stdout: '', stderr: '' });
  vi.spyOn(git, 'exec').mockReturnValue(bound);
  const run = () =>
    executeUpdateWorktree({
      git,
      repositoryPath: '/repo',
      worktreePath: '/worktree',
      remote: 'origin',
      sourceRef: 'refs/heads/topic',
      isActive: () => false,
    });
  return { exec, run, commands: () => exec.mock.calls.map(([args]) => args[0]) };
}

it('fetches again after a tracking ref race and fast-forwards only to the fresh result', async () => {
  const { exec, run } = setup();
  exec
    .mockRejectedValueOnce(failure(`${mismatch}\nFrom origin\n`))
    .mockResolvedValueOnce({ stdout: '', stderr: '' })
    .mockResolvedValueOnce({ stdout: latest, stderr: '' })
    .mockResolvedValueOnce({ stdout: head, stderr: '' })
    .mockRejectedValueOnce(failure('')); // latest is not already contained in HEAD
  expect(await run()).toEqual({ status: 'updated', fromOid: head, toOid: latest });
  expect(exec.mock.calls[1]).toEqual(exec.mock.calls[0]);
  expect(exec).toHaveBeenCalledWith(['merge-base', '--is-ancestor', 'HEAD', latest]);
  expect(exec).toHaveBeenCalledWith(['merge', '--ff-only', latest]);
});

it('fetches again after Git reports an incorrect old value', async () => {
  const { exec, run } = setup();
  exec
    .mockRejectedValueOnce(failure(incorrectOldValue))
    .mockResolvedValueOnce({ stdout: '', stderr: '' })
    .mockResolvedValueOnce({ stdout: latest, stderr: '' })
    .mockResolvedValueOnce({ stdout: head, stderr: '' })
    .mockRejectedValueOnce(failure('')); // latest is not already contained in HEAD
  expect(await run()).toEqual({ status: 'updated', fromOid: head, toOid: latest });
  expect(exec.mock.calls[1]).toEqual(exec.mock.calls[0]);
});

it('ignores remote progress output alongside an incorrect old value', async () => {
  const { exec, run } = setup();
  exec
    .mockRejectedValueOnce(failure(`${incorrectOldValue}\nremote: Enumerating objects: 5, done.`))
    .mockResolvedValueOnce({ stdout: '', stderr: '' })
    .mockResolvedValueOnce({ stdout: latest, stderr: '' })
    .mockResolvedValueOnce({ stdout: head, stderr: '' })
    .mockRejectedValueOnce(failure('')); // latest is not already contained in HEAD
  expect(await run()).toEqual({ status: 'updated', fromOid: head, toOid: latest });
  expect(exec.mock.calls[1]).toEqual(exec.mock.calls[0]);
});

it('retries when several mapped refs report an incorrect old value', async () => {
  const { exec, run } = setup();
  const secondRef = incorrectOldValue.replace('/topic ', '/other ');
  exec
    .mockRejectedValueOnce(failure(`${incorrectOldValue}\n${secondRef}`))
    .mockResolvedValueOnce({ stdout: '', stderr: '' })
    .mockResolvedValueOnce({ stdout: latest, stderr: '' })
    .mockResolvedValueOnce({ stdout: head, stderr: '' })
    .mockRejectedValueOnce(failure(''));
  expect(await run()).toEqual({ status: 'updated', fromOid: head, toOid: latest });
  expect(exec.mock.calls[1]).toEqual(exec.mock.calls[0]);
});

it.each([mismatch, 'fatal: could not read from remote repository'])(
  'never resolves the private ref if the second fetch fails with %s',
  async (stderr) => {
    const { exec, run, commands } = setup();
    const second = failure(stderr);
    exec.mockRejectedValueOnce(failure(mismatch)).mockRejectedValueOnce(second);
    expect(await run()).toEqual({ status: 'failed', stage: 'fetch', message: second.message });
    expect(commands()).toEqual(['fetch', 'fetch', 'update-ref']);
  }
);

it.each([
  failure(`remote: ${mismatch}`),
  failure(`remote: ${incorrectOldValue}`),
  failure(incorrectOldValue.replace('error:', 'fatal:')),
  failure(incorrectOldValue.replace('refs/remotes/', 'refs/heads/')),
  failure(mismatch.replace('refs/remotes/', 'refs/heads/')),
  failure("error: cannot lock ref 'refs/remotes/origin/topic': File exists"),
  failure(`${mismatch}\nfatal: permission denied`),
  failure(`${incorrectOldValue}\nfatal: permission denied`),
  failure(mismatch, null),
  new ExecError('git', ['fetch', mismatch], 1, '', 'fatal: missing remote ref'),
  new Error(mismatch),
])('does not retry unrelated fetch failure %#', async (error) => {
  const { exec, run, commands } = setup();
  exec.mockRejectedValueOnce(error);
  expect(await run()).toEqual({ status: 'failed', stage: 'fetch', message: error.message });
  expect(commands()).toEqual(['fetch', 'update-ref']);
});
