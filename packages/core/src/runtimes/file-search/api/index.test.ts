import { describe, expect, it } from 'vitest';
import * as fileSearch from './index';

describe('@emdash/core/runtimes/file-search/api public exports', () => {
  it('does not expose host runtime values', () => {
    const exported = fileSearch as Record<string, unknown>;

    expect(exported.FileSearchRuntime).toBeUndefined();
    expect(exported.PathIndexStore).toBeUndefined();
  });
});
