import { describe, expect, it, vi } from 'vitest';
import { hostPath } from '#runtimes/git/node/testing/paths';
import { ExecError, type BoundExec } from '#services/exec/api';
import { expectedGitCommandError } from '../api/errors';
import { GitRepositoryProvisioner } from '../repository/repository-provisioner';
import { assertSafeGitRemoteUrl, checkoutFailures, GitRemoteUrlValidationError } from './errors';

function execError(stderr: string, exitCode = 128): ExecError {
  return new ExecError('git', ['test'], exitCode, '', stderr);
}

describe('checkout failures', () => {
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
