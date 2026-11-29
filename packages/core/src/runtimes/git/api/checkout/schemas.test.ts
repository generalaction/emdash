import { describe, expect, it } from 'vitest';
import { gitObjectRefSchema } from './schemas';

const remote = { name: 'origin', url: 'https://example.com/repo.git' };

describe('gitObjectRefSchema', () => {
  it('rejects an empty branch name', () => {
    const result = gitObjectRefSchema.safeParse({
      kind: 'branch',
      branch: { type: 'local', branch: '' },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues[0]?.message).toBe('Git branch names must not be empty');
  });

  it('accepts a remote branch whose branch name starts with a dash when the full ref is safe', () => {
    expect(
      gitObjectRefSchema.safeParse({
        kind: 'branch',
        branch: { type: 'remote', remote, branch: '-foo' },
      }).success
    ).toBe(true);
  });

  it('rejects a final remote ref that starts with a dash', () => {
    expect(
      gitObjectRefSchema.safeParse({
        kind: 'branch',
        branch: {
          type: 'remote',
          remote: { ...remote, name: '-origin' },
          branch: 'main',
        },
      }).success
    ).toBe(false);
  });

  it('rejects a remote branch with an empty remote name', () => {
    const result = gitObjectRefSchema.safeParse({
      kind: 'branch',
      branch: {
        type: 'remote',
        remote: { ...remote, name: '' },
        branch: 'main',
      },
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues[0]?.message).toBe('Git remote names must not be empty');
  });
});
