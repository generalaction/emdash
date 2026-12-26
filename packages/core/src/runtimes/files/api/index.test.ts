import { describe, expect, it } from 'vitest';
import * as files from './index';

describe('@emdash/core/runtimes/files/api public exports', () => {
  it('does not expose host runtime implementations', () => {
    const exported = files as Record<string, unknown>;

    expect(exported.FilesRuntime).toBeUndefined();
    expect(exported.FileSystem).toBeUndefined();
  });
});
