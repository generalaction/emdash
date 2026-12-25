import { describe, expect, it } from 'vitest';
import { branchNameForRef } from './remote-names';

describe('script workspace branch facts', () => {
  it('local slash branch keeps its full name in EMDASH_DEFAULT_BRANCH', () => {
    expect(branchNameForRef('release/2.0', ['origin'])).toBe('release/2.0');
    expect(branchNameForRef('origin/main', ['origin'])).toBe('main');
  });
});
