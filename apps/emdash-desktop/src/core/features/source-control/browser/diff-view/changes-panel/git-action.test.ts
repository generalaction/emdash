import { err, ok } from '@emdash/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runGitAction } from './git-action';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('@emdash/ui/react/primitives', () => ({ toast: { error: toastError } }));

beforeEach(() => toastError.mockClear());

describe('runGitAction', () => {
  it('shows failure toast when the store call rejects', async () => {
    const stage = () => Promise.reject(new Error('Git checkout is unavailable'));
    await expect(runGitAction(stage, 'Failed to stage changes')).resolves.toBe(false);
    expect(toastError).toHaveBeenCalledExactlyOnceWith(
      'Failed to stage changes: Git checkout is unavailable'
    );
  });

  it('shows failure toast when git reports an error', async () => {
    const stage = async () => err({ type: 'git_error' });
    await expect(runGitAction(stage, 'Failed to stage changes')).resolves.toBe(false);
    expect(toastError).toHaveBeenCalledExactlyOnceWith('Failed to stage changes: git_error');
  });

  it('shows nothing on success', async () => {
    await expect(runGitAction(async () => ok(), 'Failed to stage changes')).resolves.toBe(true);
    expect(toastError).not.toHaveBeenCalled();
  });
});
