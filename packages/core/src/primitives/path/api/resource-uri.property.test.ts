import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hostRef } from '#primitives/host/api';
import { decodeResourceUri, encodeResourceUri } from './resource-uri';
import type { HostFileRef, HostPathRoot } from './types';

// Resource URIs name files in persisted state and links, so every file reference must survive
// an encode/decode round trip. Run count and seed come from tooling/vitest/setup-fast-check.mjs.

function segment({ allowBackslash }: { allowBackslash: boolean }) {
  return fc
    .string({ minLength: 1, unit: 'grapheme' })
    .filter(
      (value) =>
        value !== '.' &&
        value !== '..' &&
        !value.includes('/') &&
        !value.includes('\0') &&
        (allowBackslash || !value.includes('\\'))
    );
}

const host = fc.oneof(
  fc.constant(hostRef('local', 'local')),
  fc
    .string({ minLength: 1, unit: 'grapheme' })
    .filter((id) => !id.includes('\0'))
    .map((id) => hostRef('remote', id))
);

const posixPath = fc.record({
  root: fc.constant<HostPathRoot>({ kind: 'posix' }),
  segments: fc.array(segment({ allowBackslash: true }), { maxLength: 6 }),
});

const windowsRoot: fc.Arbitrary<HostPathRoot> = fc.oneof(
  fc
    .integer({ min: 0x41, max: 0x5a })
    .map((code) => ({ kind: 'drive' as const, driveLetter: String.fromCharCode(code) })),
  fc
    .tuple(segment({ allowBackslash: false }), segment({ allowBackslash: false }))
    .map(([server, share]) => ({ kind: 'unc' as const, server, share }))
);

const windowsPath = fc.record({
  root: windowsRoot,
  segments: fc.array(segment({ allowBackslash: false }), { maxLength: 6 }),
});

const fileRef: fc.Arbitrary<HostFileRef> = fc.record({
  host,
  path: fc.oneof(posixPath, windowsPath),
});

describe('resource URI properties', () => {
  it('decodes every encoded file reference back to the same reference', () => {
    fc.assert(
      fc.property(fileRef, (ref) => {
        const decoded = decodeResourceUri(encodeResourceUri(ref));
        expect(decoded).toEqual({ success: true, data: ref });
      })
    );
  });
});
