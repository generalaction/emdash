import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { toFsError } from './errors';

// Law: a file-system failure is classified by its error code alone. For every errno-style
// error (any code, any message text in any casing, including "No such file", "EXISTS",
// "permission denied" spelled to mislead), toFsError's `type` depends only on `code`, and an
// error without a recognised code is reported as `io` carrying its message.
//
// Carries the guarantee of da039f7a1a (a missing parent or an existing file was recognised by
// message text, so a lower-case "no such file" was misread) over to `toFsError`, which replaced
// the code that fix changed. Classifying by message fails this property.

const EXPECTED: Record<string, string> = {
  ENOENT: 'not-found',
  EACCES: 'permission-denied',
  EPERM: 'permission-denied',
  EEXIST: 'already-exists',
  ENOTDIR: 'not-a-directory',
  EISDIR: 'is-a-directory',
};

const messageArb = fc
  .array(
    fc.constantFrom(
      'No such file',
      'no such file or directory',
      'EXISTS',
      'File exists',
      'permission denied',
      'Not a directory',
      'is a directory',
      ' ',
      ':',
      'x'
    ),
    { maxLength: 4 }
  )
  .map((parts) => parts.join(''));

describe('toFsError (property)', () => {
  it('classifies by code, never by message', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...Object.keys(EXPECTED), 'EIO', 'EBUSY', 'ENOSPC', undefined),
        messageArb,
        (code, message) => {
          const error = Object.assign(new Error(message), code === undefined ? {} : { code });
          const classified = toFsError(error, '/p');
          const expected = code && code in EXPECTED ? EXPECTED[code] : 'io';
          expect(classified.type).toBe(expected);
          if (expected === 'io') expect(classified).toMatchObject({ message });
        }
      )
    );
  });
});
