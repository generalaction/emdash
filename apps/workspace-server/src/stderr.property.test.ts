import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorText, writeStderrLine } from './stderr';

// Property: the daemon's direct stderr writes never carry credentials. For every error
// message that embeds a credential header (`Authorization` / `Proxy-Authorization`, any
// auth scheme) or a token-bearing URL, at any position in surrounding text,
// writeStderrLine(...) writes exactly one line that keeps the text before the credential,
// the header name or the URL's host and path, and the text after a URL, and contains none of
// the secret.
//
// Guards:
// - 4155493734, 56d4600b28 (#3456): startup/status failures were written to stderr (the
//   daemon's log file) unredacted, so credentials in error messages were persisted.

const params = { seed: 0x3456, numRuns: Number(process.env.FC_NUM_RUNS ?? 100) };

afterEach(() => {
  vi.restoreAllMocks();
});

const secretArb = fc.stringMatching(/^[A-Za-z0-9]{16,40}$/);
const fillerArb = fc.stringMatching(/^[a-z ]{0,20}$/);
const leakArb = fc.oneof(
  fc
    .record({
      header: fc.constantFrom('Authorization', 'Proxy-Authorization', 'authorization'),
      scheme: fc.constantFrom('Bearer', 'Basic', 'token', 'Digest', 'Negotiate'),
      secret: secretArb,
    })
    .map(({ header, scheme, secret }) => ({
      text: `${header}: ${scheme} ${secret}`,
      secret,
      keeps: `${header}: `,
      toEndOfLine: true,
    })),
  fc
    .record({ secret: secretArb, host: fc.constantFrom('github.com', 'example.com') })
    .map(({ secret, host }) => ({
      text: `https://x-access-token:${secret}@${host}/o/r.git`,
      secret,
      keeps: `@${host}/o/r.git`,
      toEndOfLine: false,
    }))
);

describe('writeStderrLine (property)', () => {
  it('writes no credential from an error message', () => {
    fc.assert(
      fc.property(fillerArb, leakArb, fillerArb, (before, leak, after) => {
        const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        let written: string;
        try {
          writeStderrLine(
            `workspace-server failed: ${errorText(new Error(`${before} ${leak.text} ${after}`))}`
          );
          written = write.mock.calls.map(([chunk]) => String(chunk)).join('');
        } finally {
          write.mockRestore();
        }
        // One line, with the text around the credential kept and the secret gone. A header's
        // value runs to the end of its line, so text after a header goes with it.
        expect(written.indexOf('\n')).toBe(written.length - 1);
        expect(written.startsWith(`workspace-server failed: ${before} `)).toBe(true);
        expect(written).toContain(leak.keeps);
        if (!leak.toEndOfLine) expect(written.endsWith(`${leak.keeps} ${after}\n`)).toBe(true);
        expect(written).not.toContain(leak.secret);
      }),
      params
    );
  });
});
