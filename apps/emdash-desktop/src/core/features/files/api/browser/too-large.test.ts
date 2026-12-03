import { WireError } from '@emdash/wire/rpc';
import { describe, expect, it } from 'vitest';
import { copyFailureDescription } from './too-large';

describe('copyFailureDescription', () => {
  it('says the file is too large to copy when it cannot be transferred in one piece', () => {
    const error = new WireError(
      'TOO_LARGE',
      "Wire response for call 'files.fs.readText' is too large"
    );
    expect(copyFailureDescription(error)).toBe('File is too large to copy.');
  });

  it('keeps the message of other failures', () => {
    expect(copyFailureDescription(new WireError('DISCONNECTED', 'gone'))).toBe('gone');
    expect(copyFailureDescription('odd')).toBe('The file could not be copied.');
  });
});
