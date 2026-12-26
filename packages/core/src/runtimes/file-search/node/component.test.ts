import { describe, expect, it } from 'vitest';
import { fileSearchComponentConfigSchema } from './component';

describe('fileSearchComponentConfigSchema', () => {
  it('requires a database path and accepts optional search-engine configuration', () => {
    expect(
      fileSearchComponentConfigSchema.parse({
        databasePath: '/tmp/file-search.db',
        ripgrepPath: 'rg',
      })
    ).toEqual({
      databasePath: '/tmp/file-search.db',
      ripgrepPath: 'rg',
    });
    expect(() => fileSearchComponentConfigSchema.parse({ databasePath: '' })).toThrow();
    expect(() => fileSearchComponentConfigSchema.parse({ databasePath: 'file-search.db' })).toThrow(
      'must be absolute'
    );
    expect(() =>
      fileSearchComponentConfigSchema.parse({
        databasePath: '/tmp/file-search.db',
        ripgrepPath: '',
      })
    ).toThrow();
  });
});
