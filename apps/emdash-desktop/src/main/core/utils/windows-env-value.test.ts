import { describe, expect, it } from 'vitest';
import { getWindowsEnvValue } from './exec';

describe('getWindowsEnvValue', () => {
  it.each([
    [
      'prefers the exact key',
      { systemroot: 'C:\\Other', SystemRoot: 'C:\\Windows' },
      'C:\\Windows',
    ],
    ['falls back to another casing', { SYSTEMROOT: 'C:\\Windows' }, 'C:\\Windows'],
    [
      'skips undefined values',
      { SystemRoot: undefined, systemroot: undefined, SYSTEMROOT: 'C:\\Windows' },
      'C:\\Windows',
    ],
    ['returns undefined when no casing exists', { PATH: 'C:\\bin' }, undefined],
  ])('%s', (_title, env, expected) => {
    expect(getWindowsEnvValue(env, 'SystemRoot')).toBe(expected);
  });
});
