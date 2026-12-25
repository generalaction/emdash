import { describe, expect, it, vi } from 'vitest';
import { hostPath } from '#runtimes/git/node/testing/paths';
import { ExecError, type BoundExec } from '#services/exec/api';
import { expectedGitCommandError } from '../api/errors';
import { GitRepositoryProvisioner } from '../repository/repository-provisioner';
import { assertSafeGitRemoteUrl, checkoutFailures, GitRemoteUrlValidationError } from './errors';

// Shaped like a GitHub token without being one.
const GITHUB_TOKEN = `ghp_${'a'.repeat(36)}`;

function execError(stderr: string, exitCode = 128, stdout = ''): ExecError {
  return new ExecError('git', ['test'], exitCode, stdout, stderr);
}

describe('checkout failures', () => {
  it('recognizes the ls-tree diagnostic for an unborn HEAD', () => {
    expect(checkoutFailures.isUnbornHead(execError('fatal: Not a valid object name HEAD'))).toBe(
      true
    );
    expect(checkoutFailures.isUnbornHead(execError('fatal: Not a valid object name HEAD:a.txt'))).toBe(
      false
    );
  });

  it('maps checkout operation failures to their declared variants', () => {
    expect(
      checkoutFailures.commit(execError('nothing to commit, working tree clean'))
    ).toMatchObject({
      success: false,
      error: { type: 'nothing_to_commit' },
    });
    expect(checkoutFailures.pull(execError('fatal: no upstream configured'))).toMatchObject({
      success: false,
      error: { type: 'no_upstream' },
    });
  });

  it('rethrows failures that did not come from Git execution', () => {
    const bug = new TypeError('classifier bug');
    expect(() => checkoutFailures.commit(bug)).toThrow(bug);
  });
});

describe('pull failures that mention conflicts', () => {
  const fetchProgress = [
    'From https://example.com/acme/conflict-resolver',
    '   5107da3..de924fe  fix/conflict-check -> origin/fix/conflict-check',
  ].join('\n');

  it.each([
    {
      type: 'no_upstream',
      stderr:
        'There is no tracking information for the current branch.\n    git branch --set-upstream-to=origin/<branch> fix/conflict-check',
    },
    {
      type: 'diverged',
      stderr: `${fetchProgress}\nhint: You have divergent branches and need to specify how to reconcile them.\nfatal: Need to specify how to reconcile divergent branches.`,
    },
    {
      type: 'git_error',
      stderr: `${fetchProgress}\nfatal: Not possible to fast-forward, aborting.`,
    },
    {
      type: 'git_error',
      stderr: `${fetchProgress}\nerror: Your local changes to the following files would be overwritten by merge:\n\tCONFLICT (content): Merge conflict in a.txt\nAborting`,
    },
    {
      type: 'git_error',
      stderr: `${fetchProgress}\nhint: Could not execute the todo command\nhint:     pick 1587075 # Merge conflict in parser`,
    },
    {
      type: 'git_error',
      stderr:
        "fatal: '/srv/my merge conflict repo/conflict-resolver.git' does not appear to be a git repository",
    },
    {
      type: 'auth_required',
      stderr:
        "fatal: could not read Username for 'https://example.com/acme/conflict-resolver.git': terminal prompts disabled",
    },
    {
      type: 'auth_failed',
      stderr:
        'conflict-resolver@example.com: Permission denied (password).\nfatal: Could not read from remote repository.',
    },
    {
      type: 'network_error',
      stderr:
        "fatal: unable to access 'https://example.com/acme/conflict-resolver.git/': Could not resolve host: example.com",
    },
  ])('classifies $type by its cause: $stderr', ({ type, stderr }) => {
    expect(checkoutFailures.pull(execError(stderr))).toMatchObject({
      success: false,
      error: { type, message: stderr },
    });
  });

  it.each([
    'CONFLICT (content): Merge conflict in a.txt',
    'error: could not apply d4c6150... ours\nhint: Resolve all conflicts manually, mark them as resolved with',
    'error: Pulling is not possible because you have unmerged files.',
    'fatal: Exiting because of an unresolved conflict.',
  ])('recognizes the conflict diagnostic on stderr: %s', (stderr) => {
    expect(checkoutFailures.pull(execError(stderr))).toMatchObject({
      success: false,
      error: { type: 'conflict', message: stderr },
    });
  });

  it.each([
    'Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt',
    // The `resolve` merge strategy names no conflicts on stdout.
    'Auto-merging a.txt\nAutomatic merge failed; fix conflicts and then commit the result.',
  ])('prefers the conflict diagnostic on stdout over stderr: %s', (stdout) => {
    const stderr = `${fetchProgress}\nhint: Resolve all conflicts manually, mark them as resolved with`;

    expect(checkoutFailures.pull(execError(stderr, 1, `${stdout}\n`))).toMatchObject({
      success: false,
      error: { type: 'conflict', message: stdout },
    });
  });

  it.each([
    { stream: 'stdout', stdout: 'CONFLICT (content): Merge conflict in a.txt\n', stderr: '' },
    { stream: 'stderr', stdout: '', stderr: 'fatal: Exiting because of an unresolved conflict.\n' },
  ])('redacts secrets in a conflict reported on $stream', ({ stdout, stderr }) => {
    const secrets = `From https://ci:s3cr3t-pa55@example.com/acme/repo\nremote: ${GITHUB_TOKEN}`;
    const error = execError(stderr && stderr + secrets, 1, stdout && stdout + secrets);

    const result = checkoutFailures.pull(error);

    expect(result).toMatchObject({ success: false, error: { type: 'conflict' } });
    expect(JSON.stringify(result)).toContain('[REDACTED_CREDENTIALS]');
    expect(JSON.stringify(result)).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(JSON.stringify(result)).not.toContain('s3cr3t-pa55');
    expect(JSON.stringify(result)).not.toContain(GITHUB_TOKEN);
  });
});

describe('rejected remote URLs', () => {
  const url = '-https://reviewer:s3cr3t-pa55@example.com/acme/repo.git';

  it('redacts credentials in the validation error', () => {
    const error = new GitRemoteUrlValidationError(url);

    expect(error.message).toBe(
      "Invalid git remote URL: unsafe URL '-https://[REDACTED_CREDENTIALS]@example.com/acme/repo.git'"
    );
    expect(error.url).not.toContain('s3cr3t-pa55');
    expect(JSON.stringify(error)).not.toContain('s3cr3t-pa55');
    expect(error.stack).not.toContain('s3cr3t-pa55');
    expect(() => assertSafeGitRemoteUrl(url)).toThrow(GitRemoteUrlValidationError);
  });

  it('keeps credentials out of the Git command error', () => {
    const error = expectedGitCommandError(new GitRemoteUrlValidationError(url));

    expect(error).toMatchObject({ type: 'git_error' });
    expect(JSON.stringify(error)).not.toContain('s3cr3t-pa55');
    expect(JSON.stringify(error)).toContain('[REDACTED_CREDENTIALS]');
  });

  it('keeps credentials out of a rejected clone', async () => {
    const exec = vi.fn();
    const provisioner = new GitRepositoryProvisioner({ exec } as unknown as BoundExec);

    const result = await provisioner.cloneRepository(url, hostPath('/tmp/emdash-clone-target'));

    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain('s3cr3t-pa55');
    expect(JSON.stringify(result)).toContain('[REDACTED_CREDENTIALS]');
    expect(exec).not.toHaveBeenCalled();
  });
});
