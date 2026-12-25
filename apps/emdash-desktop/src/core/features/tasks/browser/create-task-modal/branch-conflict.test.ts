import { describe, expect, it } from 'vitest';
import { isSameBranch } from '@core/features/tasks/api/browser/create-task-modal/branch-conflict';

describe('isSameBranch', () => {
  it('feature/login does not conflict with login', () => {
    expect(isSameBranch('feature/login', 'login', ['origin'])).toBe(false);
  });

  it('matches exact names and names recorded with a known remote', () => {
    expect(isSameBranch('main', 'main', [])).toBe(true);
    expect(isSameBranch('origin/main', 'main', ['origin'])).toBe(true);
    expect(isSameBranch('origin/feature/login', 'feature/login', ['origin'])).toBe(true);
    expect(isSameBranch('team/fork/main', 'main', ['origin', 'team/fork'])).toBe(true);
  });

  it('does not treat an unknown prefix as a remote', () => {
    expect(isSameBranch('upstream/main', 'main', ['origin'])).toBe(false);
  });
});
