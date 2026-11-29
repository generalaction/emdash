import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorText, writeStderrLine } from './stderr';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('writeStderrLine', () => {
  it('redacts credentials before writing a line', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    writeStderrLine(
      `workspace-server failed: ${errorText(new Error('proxy said Proxy-Authorization: Digest response="fakeresponse"'))}`
    );

    expect(write).toHaveBeenCalledWith(
      'workspace-server failed: proxy said Proxy-Authorization: [REDACTED]\n'
    );
  });

  it('describes non-Error values', () => {
    expect(errorText('token=faketoken')).toBe('token=faketoken');
  });
});
