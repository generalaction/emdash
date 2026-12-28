import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  wireTerminalUrlDetector,
  type DetectedPreviewUrl,
  type TerminalOutputSource,
} from './url-detector';

/*
 * Law of preview detection from terminal output: for every loopback dev-server URL u (http or
 * https; localhost, 127.0.0.1, 0.0.0.0, [::1] or [::]; any port; a path whose brackets are balanced;
 * an optional query) printed with text before it and followed by any run of sentence
 * punctuation and unmatched closing brackets (`.`, `,`, `)`, `]`, quotes, ...), the detector
 * reports exactly one server: u's protocol, host and port, and u's own path and query. This
 * holds however the output is split into chunks, and however much output follows u.
 *
 * Guards:
 * - f9b5135bf9 (#2544) the detector built the preview URL from the raw match, so a URL followed
 *   by punctuation in terminal output, such as `(see http://localhost:3000/foo)` or
 *   `http://localhost:3000/.`, was reported with the punctuation in its path.
 * - a URL split across two PTY reads was reported from its first part as a second server, e.g.
 *   `http://localhost:30` as port 30 next to port 3000, or `http://localhost` as port 80.
 * - a URL waiting at the end of one read for whitespace was lost when the next read carried more
 *   output than the detector's buffer holds, since the buffer was trimmed before it was scanned.
 *
 * Conversely, a URL whose authority only starts like a loopback one, such as
 * `http://localhost.example.com`, `http://localhost:80@example.com` or `http://localhost:3000abc`,
 * is never reported, however it is split, and does not hide a loopback URL printed after it. For
 * any authority, a report agrees with the host and port that `new URL` reads from the whole URL.
 */

const word = fc.stringMatching(/^[A-Za-z0-9_~-]{1,6}$/);
const host = fc.constantFrom(
  { text: 'localhost', reported: 'localhost' as const },
  { text: '127.0.0.1', reported: '127.0.0.1' as const },
  { text: '0.0.0.0', reported: '127.0.0.1' as const },
  { text: '[::1]', reported: '::1' as const },
  { text: '[::]', reported: '::1' as const }
);
const pathPart = fc.oneof(
  word,
  word.map((w) => `${w}(${w})`),
  word.map((w) => `${w}[${w}]`)
);
const url = fc.record({
  scheme: fc.constantFrom('http', 'https'),
  host,
  port: fc.integer({ min: 10, max: 65535 }),
  path: fc.array(pathPart, { maxLength: 4 }),
  query: fc.option(
    word.map((w) => `?q=${w}`),
    { nil: '' }
  ),
});
const foreignAuthority = fc
  .tuple(
    host,
    fc.option(
      fc.integer({ min: 0, max: 65535 }).map((port) => `:${port}`),
      { nil: '' }
    ),
    fc.oneof(
      word.map((w) => `.${w}.example`),
      word.map((w) => `-${w}.example:3000`),
      word.map((w) => `_${w}x`),
      word.map((w) => `x${w}`),
      word.map((w) => `%2e${w}`),
      word.map((w) => `@${w}.example`),
      word.map((w) => `:${w}@${w}.example:3000`)
    )
  )
  .map(([h, port, junk]) => `${h.text}${port}${junk}`);
const authority = fc
  .array(
    fc.oneof(
      host.map((h) => h.text),
      fc.constantFrom('.', ':', '@', '-', '_', '%', '*', '&', '0', '1', '80', '3000', '65536', 'a')
    ),
    { minLength: 1, maxLength: 6 }
  )
  .map((parts) => parts.join(''))
  // Elsewhere `[` ends the URL, as in `http://localhost:3000[docs]`.
  .filter((text) => !/[^@]\[/.test(text));
const punctuation = fc.string({
  unit: fc.constantFrom(',', '.', '!', '?', ';', ':', "'", '"', '<', '>', '}', ')', ']'),
  minLength: 1,
  maxLength: 6,
});
const prefix = fc.constantFrom('', 'Local: ', 'ready on ', '(see ', '  ➜  Local:   ');
const control = fc.constantFrom('\r', '\x1b[5;1H', '\x1b[2K');
const sgr = fc.constantFrom(
  '\x1b[m',
  '\x1b[0m',
  '\x1b[39m',
  '\x1b[1;36m',
  '\x1b[38:2::1:2:3m',
  '\x9b36m'
);
const transparent = fc.oneof(
  sgr,
  fc.stringMatching(/^\x1b[ -/]{1,3}[0-~]$/),
  fc.constantFrom('\x1b(B', '\x1b=', '\x1b>', '\x0e', '\x0f')
);
const inlineStyles = fc.array(fc.tuple(fc.nat(), transparent), { minLength: 1, maxLength: 4 });
const suffix = fc.oneof(
  fc.constantFrom('', '\n', ' and more\n', '\r\n'),
  control.map((c) => `${c}Ready\n`)
);
const fillers = fc.oneof(
  fc.constant(['.', '.', '.']),
  fc.array(fc.oneof(control, transparent, fc.constant('.')), { maxLength: 3 })
);
// More than the detector keeps between chunks (4096 characters).
const buildOutput = 'built assets/chunk-0123456789.js\n'.repeat(160);

function fakePty(): TerminalOutputSource & { emit(data: string): void } {
  const handlers: Array<(data: string) => void> = [];
  return {
    onData: (handler) => handlers.push(handler),
    onExit: () => {},
    emit: (data) => handlers.forEach((handler) => handler(data)),
  };
}

function detectChunks(chunks: string[], progress: readonly string[] = []): DetectedPreviewUrl[] {
  const pty = fakePty();
  const detected: DetectedPreviewUrl[] = [];
  const stop = wireTerminalUrlDetector({
    pty,
    probeLocalPorts: false,
    onDetected: (server) => {
      detected.push(server);
    },
  });

  for (const chunk of chunks) pty.emit(chunk);
  for (const chunk of progress) {
    vi.advanceTimersByTime(50);
    pty.emit(chunk);
  }
  vi.advanceTimersByTime(200 - progress.length * 50);
  const withinBound = detected.slice();
  vi.runAllTimers();
  stop();
  expect(detected).toEqual(withinBound);
  return withinBound;
}

describe('terminal preview URL detection properties', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports a URL followed by punctuation with the URL’s own path', () => {
    fc.assert(
      fc.property(url, punctuation, prefix, suffix, (u, trailing, before, after) => {
        const text = `${u.scheme}://${u.host.text}:${u.port}/${u.path.join('/')}${u.query}`;
        const expected = new URL(text);

        const detected = detectChunks([`${before}${text}${trailing}${after}`]);

        expect(detected).toEqual([
          {
            protocol: `${u.scheme}:`,
            host: u.host.reported,
            port: u.port,
            urlPath: `${expected.pathname}${expected.search}`,
          },
        ]);
      })
    );
  });

  it('reports the full URL once by the deadline at every split position', () => {
    fc.assert(
      fc.property(
        url,
        fc.oneof(punctuation, fc.constant('')),
        prefix,
        suffix,
        fillers,
        inlineStyles,
        (u, trailing, before, after, progress, styles) => {
          const text = `${u.scheme}://${u.host.text}:${u.port}/${u.path.join('/')}${u.query}`;
          const expected = new URL(text);
          const styled = text.split('');
          for (const [seed, code] of styles) {
            const index = 1 + (seed % (styled.length - 1));
            styled[index] = code + styled[index];
          }
          const output = `${before}${styled.join('')}${trailing}${after}`;
          for (let split = 0; split <= output.length; split++) {
            // The split can fall inside a URL or its terminator; progress writes follow
            // the whole token, so a CR or cursor movement cannot legitimately divide its path.
            const detected = detectChunks([output.slice(0, split), output.slice(split)], progress);
            expect(detected).toEqual([
              {
                protocol: `${u.scheme}:`,
                host: u.host.reported,
                port: u.port,
                urlPath: `${expected.pathname}${expected.search}`,
              },
            ]);
          }
        }
      )
    );
  });

  it('reports a split URL once even when more output than the buffer holds follows it', () => {
    fc.assert(
      fc.property(url, prefix, fc.nat(), (u, before, splitSeed) => {
        const text = `${u.scheme}://${u.host.text}:${u.port}/${u.path.join('/')}${u.query}`;
        const expected = new URL(text);
        const line = `${before}${text}\n`;
        // Split anywhere in the line, so the second chunk always carries all of the build output.
        const split = splitSeed % (line.length + 1);

        const detected = detectChunks([line.slice(0, split), line.slice(split) + buildOutput]);

        expect(detected).toEqual([
          {
            protocol: `${u.scheme}:`,
            host: u.host.reported,
            port: u.port,
            urlPath: `${expected.pathname}${expected.search}`,
          },
        ]);
      })
    );
  });

  it('never reports a URL that only starts like a loopback one, but reports the next URL', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('http', 'https'),
        foreignAuthority,
        fc.constantFrom('', '/', '/app', '?q=1', '#top'),
        prefix,
        fc.nat(),
        (scheme, foreign, tail, before, splitSeed) => {
          const line = `${before}${scheme}://${foreign}${tail}\n`;
          const split = splitSeed % (line.length + 1);
          const chunks = [line.slice(0, split), line.slice(split)];
          expect(detectChunks(chunks)).toEqual([]);
          expect(detectChunks([...chunks, 'http://localhost:5173/\n'])).toEqual([
            { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' },
          ]);
        }
      )
    );
  });

  it('only reports the host and port that the whole URL has', () => {
    fc.assert(
      fc.property(fc.constantFrom('http', 'https'), authority, (scheme, text) => {
        const [detected, ...others] = detectChunks([`${scheme}://${text}/app\n`]);
        expect(others).toEqual([]);
        if (!detected) return;
        const whole = new URL(`${scheme}://${text}/app`);
        const reported = new URL(
          `${detected.protocol}//${detected.host === '::1' ? '[::1]' : detected.host}:${detected.port}${detected.urlPath}`
        );
        const loopback = whole.hostname.replace('0.0.0.0', '127.0.0.1').replace('[::]', '[::1]');
        expect(reported.href).toBe(
          `${whole.protocol}//${loopback}${whole.port && `:${whole.port}`}/app`
        );
      })
    );
  });
});
