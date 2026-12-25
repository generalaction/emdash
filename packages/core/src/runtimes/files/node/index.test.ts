import { describe, expect, it } from 'vitest';
import * as files from './index';

describe('@emdash/core/runtimes/files/node public exports', () => {
  it('does not expose host runtime internals', () => {
    const exported = files as Record<string, unknown>;
    expect(exported.RootResource).toBeUndefined();
    expect(exported.FileSystemRuntime).toBeUndefined();
  });
});
