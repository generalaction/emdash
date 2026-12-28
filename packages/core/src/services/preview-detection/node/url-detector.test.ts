import { StringDecoder } from 'node:string_decoder';
import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROBE_FAST_INTERVAL_MS,
  PROBE_STEADY_INTERVAL_MS,
  URL_SETTLE_MS,
  wireTerminalUrlDetector,
  type DetectedPreviewUrl,
  type PreviewSourceClosed,
  type TerminalOutputSource,
} from './url-detector';

function fakePty(): TerminalOutputSource & {
  emitData(data: string): void;
  emitExit(): void;
} {
  const dataHandlers: Array<(data: string) => void> = [];
  const exitHandlers: Array<() => void> = [];

  return {
    onData: (handler) => dataHandlers.push(handler),
    onExit: (handler) => exitHandlers.push(handler),
    emitData(data) {
      for (const handler of dataHandlers) handler(data);
    },
    emitExit() {
      for (const handler of exitHandlers) handler();
    },
  };
}

describe('wireTerminalUrlDetector', () => {
  it('reports each localhost URL once with normalized host and path details', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const closed: PreviewSourceClosed[] = [];

    wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
      onSourceClosed: (event) => {
        closed.push(event);
      },
    });

    pty.emitData(
      '\x1b[32mready\x1b[0m http://localhost:3000/app?tab=1#top and http://0.0.0.0:5173/\n'
    );
    pty.emitData('duplicate http://localhost:3000/ignored\n');
    pty.emitData('later https://127.0.0.1:8443/admin and http://[::1]:4173/ipv6\n');
    pty.emitExit();

    expect(detected).toEqual([
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3000,
        urlPath: '/app?tab=1#top',
      },
      {
        protocol: 'http:',
        host: '127.0.0.1',
        port: 5173,
        urlPath: '/',
      },
      {
        protocol: 'https:',
        host: '127.0.0.1',
        port: 8443,
        urlPath: '/admin',
      },
      {
        protocol: 'http:',
        host: '::1',
        port: 4173,
        urlPath: '/ipv6',
      },
    ]);
    expect(closed).toEqual([{ reason: 'pty-exit' }]);
  });

  it('accepts expanded IPv6 loopback but rejects other IPv6 addresses', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];

    wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
    });

    pty.emitData('loopback http://[0:0:0:0:0:0:0:1]:5173/\n');
    pty.emitData('not loopback http://[2001:db8::1]:5173/\n');

    expect(detected).toEqual([
      {
        protocol: 'http:',
        host: '::1',
        port: 5173,
        urlPath: '/',
      },
    ]);
  });

  it('probes IPv6 loopback without URL brackets', async () => {
    const pty = fakePty();
    const probes: Array<{ host: string; port: number }> = [];

    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async (host, port) => {
        probes.push({ host, port });
        return true;
      },
      onDetected: () => {},
    });

    pty.emitData('ready http://[::1]:5173/\n');
    await vi.waitFor(() => expect(probes).toEqual([{ host: '::1', port: 5173 }]));
    stop();
  });

  it('trims unmatched trailing parentheses from detected preview URLs', () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];

    wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
    });

    pty.emitData('Local: (http://localhost:3000/)\n');
    pty.emitData('Balanced path: http://localhost:3001/foo(bar)\n');
    pty.emitData('Extra closing path: http://localhost:3002/foo(bar))\n');

    expect(detected).toEqual([
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3000,
        urlPath: '/',
      },
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3001,
        urlPath: '/foo(bar)',
      },
      {
        protocol: 'http:',
        host: 'localhost',
        port: 3002,
        urlPath: '/foo(bar)',
      },
    ]);
  });
});

describe('URLs split across output chunks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function detectorHarness() {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const stop = wireTerminalUrlDetector({
      pty,
      probeLocalPorts: false,
      onDetected: (server) => {
        detected.push(server);
      },
    });
    return { pty, detected, stop };
  }

  const vite = (port: number) =>
    `  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m${port}\x1b[22m/\x1b[39m\n`;
  const link = (end: string) =>
    `\x1b]8;;http://localhost:9000/hidden${end}http://localhost:5173/app\x1b]8;;${end}\n`;
  const inlineColors: [string, string, string][] = [
    ['cyan port', 'Local: http://localhost:\x1b[36m5173\x1b[0m/\n', '5173/'],
    [
      'compound SGR',
      '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[0m:   \x1b[36mhttp://localhost:\x1b[1;36m5173\x1b[0;36m/app/\x1b[0m\n',
      '5173/app/',
    ],
    [
      'nested chalk',
      'Local: \x1b[36mhttp://localhost:\x1b[1m\x1b[33m5173\x1b[39m\x1b[22m/app\x1b[39m\n',
      '5173/app',
    ],
    ['bold colon', 'Local: \x1b[36mhttp://localhost\x1b[1m:5173\x1b[22m/\x1b[39m\n', '5173/'],
    [
      'separate host and port colors',
      'Local: \x1b[36mhttp://localhost\x1b[39m:\x1b[32m5173\x1b[39m/\n',
      '5173/',
    ],
    [
      'full reset after bold port',
      'Local: http://localhost:\x1b[1m5173\x1b[0m/app/\n',
      '5173/app/',
    ],
    [
      'styled path',
      'Local: \x1b[36mhttp://localhost:3000/\x1b[1mapp\x1b[22m/docs\x1b[39m\n',
      '3000/app/docs',
    ],
    [
      'underlined origin and dim path',
      'Local: \x1b[4mhttp://localhost:3000\x1b[24m\x1b[2m/api\x1b[22m\n',
      '3000/api',
    ],
  ];
  describe.each([
    ...inlineColors,
    ...inlineColors.map(([name, banner, address]) => [
      `${name} with charset after each reset`,
      banner.replace(/\x1b\[(?:0(?:;\d+)*|22|24|39)?m/g, '$&\x1b(B'),
      address,
    ]),
    // Raw tmux PTY reads, including the bytes outside the URL.
    [
      'captured local Vite',
      '\x1b[1;10r\x1b[1;1H\x1b[2;10r\x1b[9S\x1b[1;1H\x1b[K\r\n' +
        '  \x1b[32m\x1b[1mVITE\x1b(B\x1b[m\x1b[32m v7.3.8\x1b[39m  \x1b[2mready in \x1b(B\x1b[m\x1b[1m202\x1b(B\x1b[m ms' +
        '\x1b[1;11r\x1b[4;1H  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b(B\x1b[m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b(B\x1b[m\x1b[36m/app/\r\n\x1b(B\x1b[m',
      '5173/app/',
    ],
    [
      'captured remote Vite',
      '  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b(B\x1b[m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b(B\x1b[m\x1b[36m/app/\r\n' +
        '\x1b[39m\x1b[2m  \x1b[32m➜\x1b[39m  \x1b[1mNetwork\x1b(B\x1b[m\x1b[2m: use \x1b(B\x1b[m\x1b[1m--host\x1b(B\x1b[m\x1b[2m to expose\r\n' +
        '\x1b(B\x1b[m\x1b[32m\x1b[2m  ➜\x1b[39m  press \x1b(B\x1b[m\x1b[1mh + enter\x1b(B\x1b[m\x1b[2m to show help\r\n\x1b(B\x1b[m',
      '5173/app/',
    ],
    ['OSC 8 (ST)', link('\x1b\\'), '5173/app'],
    ['OSC 8 (BEL)', link('\x07'), '5173/app'],
    // Reconstructed color-on banners from the frameworks' output formats, not live captures.
    ['Vite', vite(5173), '5173/'],
    [
      'Next.js',
      '  \x1b[35m\x1b[1m▲ Next.js 15.1.0\x1b[22m\x1b[39m\n  - Local:        http://localhost:3000\n',
      '3000/',
    ],
    ['Astro', '  \x1b[32m┃\x1b[39m Local    \x1b[36mhttp://localhost:4321/\x1b[39m\n', '4321/'],
    [
      'webpack-dev-server',
      '<i> [webpack-dev-server] Loopback: \x1b[36mhttp://localhost:8080/\x1b[39m\n',
      '8080/',
    ],
    [
      'Nuxt / listhen',
      '  \x1b[32m➜\x1b[39m Local:    \x1b[36m\x1b[4mhttp://localhost:\x1b[1m3000\x1b[22m/\x1b[24m\x1b[39m\n',
      '3000/',
    ],
    ['Remix (Vite)', vite(5173), '5173/'],
    ['ng serve', vite(4200), '4200/'],
  ])('%s', (_name, banner, address) => {
    function check(chunks: string[]) {
      const { pty, detected, stop } = detectorHarness();
      for (const chunk of chunks) pty.emitData(chunk);
      const url = new URL(`http://localhost:${address}`);
      const expected = [
        {
          protocol: url.protocol,
          host: url.hostname,
          port: Number(url.port),
          urlPath: url.pathname,
        },
      ];
      expect(detected).toEqual(expected);
      vi.runAllTimers();
      stop();
      expect(detected).toEqual(expected);
    }

    it('reports exactly the visible URL unsplit', () => check([banner]));
    it('reports exactly the visible URL at every byte split', () => {
      const bytes = Buffer.from(banner);
      for (let i = 0; i <= bytes.length; i++) {
        const decoder = new StringDecoder('utf8');
        check([decoder.write(bytes.subarray(0, i)), decoder.end(bytes.subarray(i))]);
      }
    });
  });

  it.each([22, 24])('joins the captured tmux port reads %i ms apart', (gap) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b[36mhttp://localhost:\x1b[1m30\x1b(B\x1b[m');
    vi.advanceTimersByTime(gap);
    expect(detected).toEqual([]);
    pty.emitData('\x1b[36m\x1b[1m00\x1b(B\x1b[m\x1b[36m/app/\r\n\x1b(B\x1b[m');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app/' },
    ]);
    vi.runAllTimers();
    expect(detected).toHaveLength(1);
  });

  it.each([
    '\x1b(B',
    '\x1b(0',
    '\x1b)0',
    '\x1b*A',
    '\x1b+B',
    '\x1b /~',
    '\x1b=',
    '\x1b>',
    '\x0e',
    '\x0f',
  ])('keeps %j transparent even one byte per read', (control) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('http://localhost:30');
    for (const byte of control) pty.emitData(byte);
    pty.emitData('00/app/\n');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app/' },
    ]);
  });

  it('never scans OSC payload, even across idle, overflow and a split string terminator', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('\x1b]8;;http://localhost:9000/hidden');
    vi.advanceTimersByTime(200);
    pty.emitData('x'.repeat(5000) + 'http://localhost:9999/private\x1b');
    vi.advanceTimersByTime(200);
    expect(detected).toEqual([]);
    pty.emitData('\\http://localhost:5173/app\x1b]8;;\x1b\\Ready');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/app' },
    ]);
  });

  it('does not report a phantom port when a colored URL is split inside an escape', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('  ➜  Local:   http://localhost:\x1b[1');
    pty.emitData('m5173\x1b[22m');
    pty.emitData('/app/\x1b[39m');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/app/' },
    ]);
  });

  it('keeps inline styling in a split scheme or host transparent', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('ht\x1b[1mtp://local\x1b[36m');
    pty.emitData('host:3000/app\x1b[0m');
    vi.advanceTimersByTime(URL_SETTLE_MS - 1);
    expect(detected).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app' },
    ]);
  });

  it('does not report a partial port or path', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://localhost:30');
    pty.emitData('00/ap');
    pty.emitData('p\n');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app' },
    ]);
  });

  it('does not report a host whose port has not arrived yet', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://127.0.0.1');
    pty.emitData(':8000/ done\n');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([{ protocol: 'http:', host: '127.0.0.1', port: 8000, urlPath: '/' }]);
  });

  it('reports a URL at the end of the output once the output goes idle', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://localhost:30');
    vi.advanceTimersByTime(URL_SETTLE_MS - 1);
    pty.emitData('00/');
    vi.advanceTimersByTime(URL_SETTLE_MS - 1);
    expect(detected).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it('does not keep Node alive just to settle a URL', () => {
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      const { pty } = detectorHarness();
      pty.emitData('http://localhost:3000/');
      expect(timer.mock.lastCall?.[1]).toBe(URL_SETTLE_MS);
      expect(timer.mock.results.at(-1)?.value.hasRef()).toBe(false);
    } finally {
      timer.mockRestore();
    }
  });

  it.each(['.', '\x1b[0m'])('reports within 200 ms even with continuous %j output', (progress) => {
    const { pty, detected } = detectorHarness();
    pty.emitData('http://localhost:30');
    for (const chunk of ['00/', progress, progress]) {
      vi.advanceTimersByTime(50);
      pty.emitData(chunk);
    }
    vi.advanceTimersByTime(50);
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it('does not turn a split invalid port into a preview', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData('http://localhost:9000');
    pty.emitData('0\n');
    vi.advanceTimersByTime(200);
    expect(detected).toEqual([]);
  });

  it.each(['/\r', '/\x1b[2K', '/\x1b[5;1H', '/\x1b]0;title\x07', '/\x1b7', '/\x1b8', '/\x1bM'])(
    'reports immediately at %j without fusing subsequent text into the URL',
    (ending) => {
      const { pty, detected } = detectorHarness();
      pty.emitData(`http://localhost:5173${ending}`);
      const expected = [{ protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' }];
      expect(detected).toEqual(expected);
      pty.emitData('Compiling...\n');
      vi.advanceTimersByTime(200);
      expect(detected).toEqual(expected);
    }
  );

  // More than the detector keeps between chunks (4096 characters).
  const buildOutput = 'built assets/chunk-0123456789.js\n'.repeat(160);

  it('reports a URL held back at the end of a chunk when the next chunk overflows the buffer', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('ready http://localhost:3000/');
    pty.emitData(`\n${buildOutput}`);

    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
    vi.advanceTimersByTime(URL_SETTLE_MS);
    expect(detected).toHaveLength(1);
  });

  it('reports a URL followed by more output than the buffer holds in the same chunk', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData(`ready http://localhost:3000/\n${buildOutput}`);

    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it.each([
    ['/', '.'],
    ['', '!'],
  ])('reports a pending URL ending in %j before %j output evicts it', (path, fill) => {
    const { pty, detected } = detectorHarness();
    pty.emitData(`http://localhost:3000${path}`);
    pty.emitData(fill.repeat(5000));
    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' }]);
  });

  it('keeps waiting when a trim cuts only the text before a split URL', () => {
    const { pty, detected } = detectorHarness();
    pty.emitData(`${'x'.repeat(5000)} http://localhost:30`);
    pty.emitData('00/app\n');
    expect(detected).toEqual([
      { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/app' },
    ]);
  });

  it.each(['stop', 'exit'])('drops a pending URL on %s', (action) => {
    const { pty, detected, stop } = detectorHarness();

    pty.emitData('ready http://localhost:3000/');
    if (action === 'exit') pty.emitExit();
    else stop();
    expect(detected).toEqual([]);
    stop();
    pty.emitData('ignored http://localhost:5173/\n');
    vi.advanceTimersByTime(200);
    expect(detected).toEqual([]);
  });

  it('does not continue reporting or start probes if disposed by onDetected', () => {
    const pty = fakePty();
    const portProbe = vi.fn(async () => true);
    const onDetected = vi.fn(() => stop());
    const stop: () => void = wireTerminalUrlDetector({ pty, portProbe, onDetected });
    pty.emitData('http://localhost:3000/ http://localhost:5173/\n');
    vi.advanceTimersByTime(200);
    expect(onDetected).toHaveBeenCalledTimes(1);
    expect(portProbe).not.toHaveBeenCalled();
  });
});

describe('URL authority boundaries', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Feeds the chunks through a probing detector; returns detections and probed addresses. */
  async function detect(...chunks: string[]) {
    const pty = fakePty();
    const detected: string[] = [];
    const probes: string[] = [];
    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async (host, port) => {
        probes.push(`${host} ${port}`);
        return true;
      },
      onDetected: ({ protocol, host, port, urlPath }) => {
        detected.push(`${protocol}//${host} ${port} ${urlPath}`);
      },
    });
    for (const chunk of chunks) pty.emitData(chunk);
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    return { detected, probes };
  }

  const ignored = [
    'http://localhost.example.com:3000/',
    'https://localhost.example.com:8443/app',
    'http://localhost.example.com',
    'http://localhost-api.dev:8080/',
    'http://localhost_dev:3000/',
    'http://localhost2:3000/',
    'http://localhosté.example:3000/',
    'http://localhost%2eexample.com/',
    'http://127.0.0.1.nip.io:3000/',
    'http://127.0.0.10:3000/',
    'http://0.0.0.0.example.com:8080/',
    'http://[::1]evil.com:3000/',
    'http://[::1].example.com/',
    'http://localhost:80@example.com/',
    'http://localhost@example.com/',
    'http://localhost:pass,word@example.com/',
    'http://[::1]:3000@example.com/',
    'http://localhost:3000abc/app',
    'http://localhost:3000abc',
    'http://localhost:3000.example.com/',
    'http://localhost:3000-beta/',
    'http://localhost:3000:3001/',
    'http://[::1]:3000x/',
    'http://localhost:99999/',
    'http://localhost:300000/',
    'http://localhost:0/',
    'http://localhost:PORT/',
    'http://localhost:$PORT/',
    'http://localhost:${PORT}/',
    'http://localhost:<port>/',
    'http://localhost:{port}/',
    'http://localhost:[port]/',
    'http://localhost:*',
    'https://example.com/login?next=http://localhost:3000/callback',
  ];

  it.each(ignored)('neither detects nor probes %s', async (url) => {
    for (const text of [url, `${url}\n`, `see (${url}).\n`, `"${url}"\n`]) {
      expect(await detect(text)).toEqual({ detected: [], probes: [] });
    }
  });

  it.each(ignored)('ignores %s at every split position', async (url) => {
    for (let split = 1; split < url.length; split++) {
      expect(await detect(url.slice(0, split), `${url.slice(split)}\n`)).toEqual({
        detected: [],
        probes: [],
      });
    }
  });

  it.each([
    ['http://localhost', 'http://localhost 80 /'],
    ['https://localhost', 'https://localhost 443 /'],
    ['HTTP://LOCALHOST:3000', 'http://localhost 3000 /'],
    ['http://localhost?foo=1', 'http://localhost 80 /?foo=1'],
    ['http://localhost#top', 'http://localhost 80 /#top'],
    ['http://localhost:3000?foo=1#top', 'http://localhost 3000 /?foo=1#top'],
    ['http://localhost:8/', 'http://localhost 8 /'],
    ['https://127.0.0.1:8443/path', 'https://127.0.0.1 8443 /path'],
    ['http://0.0.0.0:5173', 'http://127.0.0.1 5173 /'],
    ['http://[::1]:3000/', 'http://::1 3000 /'],
    ['http://[::]:4000/', 'http://::1 4000 /'],
    ['http://user:pass@localhost:3000/', 'http://localhost 3000 /'],
    ['http://localhost:80@127.0.0.1:3000/', 'http://127.0.0.1 3000 /'],
    ['http://localhost:3000/foo_(bar)', 'http://localhost 3000 /foo_(bar)'],
    ['http://localhost:3000/@scope/a:b', 'http://localhost 3000 /@scope/a:b'],
  ])('detects %s', async (url, expected) => {
    for (const text of [url, `${url}\n`, `(${url})`, `"${url}"\n`, `${url}.\n`]) {
      expect((await detect(text)).detected).toEqual([expected]);
    }
  });

  it.each([
    ['(', ')'],
    ['[', ']'],
    ['<', '>'],
    ['"', '"'],
    ["'", "'"],
    ['`', '`'],
    ['**', '**'],
    ['│ ', '│'],
    ['', '.'],
    ['', ','],
    ['', ';'],
    ['', ':'],
    ['', '!'],
    ['', '...'],
    ['', '，然后'],
    ['请访问', '查看'],
    ['', '(press h for help)'],
    ['{"url":"', '","port":1}'],
    ['{"message":"ready on ', '\\n"}'],
    ['<a href="', '">open</a>'],
    ['[', '](http://localhost:3000)'],
  ])('detects a bare URL between %j and %j', async (before, after) => {
    for (const url of ['http://localhost:3000', 'http://[::1]:3000']) {
      const { detected } = await detect(`${before}${url}${after}\n`);
      expect(detected).toEqual([`http://${url.includes('[') ? '::1' : 'localhost'} 3000 /`]);
    }
  });

  it.each([
    'See https://localhost.example.com/docs and http://localhost:5173/\n',
    'http://localhost:80@example.com/ http://localhost:5173/\n',
    '"http://localhost.example.com","http://localhost:5173"\n',
    'http://localhost:0,http://localhost:5173\n',
  ])('detects a loopback URL after an ignored one: %s', async (text) => {
    expect(await detect(text)).toEqual({
      detected: ['http://localhost 5173 /'],
      probes: ['localhost 5173'],
    });
  });

  it.each([',', "','", '","', '|'])('detects both bare URLs separated by %j', async (separator) => {
    const { detected } = await detect(`http://localhost:3000${separator}http://[::1]:3001\n`);
    expect(detected).toEqual(['http://localhost 3000 /', 'http://::1 3001 /']);
  });

  it('does not hold a loopback URL behind an unterminated ignored one', async () => {
    const { detected } = await detect('http://localhost:5173/\nhttp://localhost.example.com');
    expect(detected).toEqual(['http://localhost 5173 /']);
  });

  it('does not detect a URL inside an ignored one after the buffer drops its start', async () => {
    const url = 'https://example.com/login?next=http://localhost:3000/callback';
    for (let kept = 4096 - url.length; kept <= 4096; kept++) {
      expect((await detect(`${url}\n`, `${' '.repeat(kept)}\n`, 'ready\n')).detected).toEqual([]);
    }
  });

  it.each([
    ['ignored hosts', (size: number) => 'http://localhost.example.com '.repeat(size / 25)],
    ['one long host', (size: number) => `http://localhost${'.a'.repeat(size / 2)}`],
    ['a long userinfo', (size: number) => `http://localhost:${'a@'.repeat(size / 2)}`],
    ['trailing punctuation', (size: number) => `http://localhost${'*.'.repeat(size / 2)}a`],
    ['unfinished schemes', (size: number) => 'http://'.repeat(size / 7)],
  ])(
    'scans %s in linear time',
    (_name, output) => {
      vi.useRealTimers(); // Growth is measured on the real clock.
      const growth = measureGrowth(
        (size) => {
          const pty = fakePty();
          const stop = wireTerminalUrlDetector({ pty, onDetected: () => {} });
          pty.emitData(output(size));
          stop();
        },
        { size: 2_000 }
      );
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});

describe('adaptive probe cadence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function probeHarness(responses: boolean[]) {
    const pty = fakePty();
    const closed: PreviewSourceClosed[] = [];
    const probeTimes: number[] = [];
    const start = Date.now();

    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async () => {
        probeTimes.push(Date.now() - start);
        return responses.length > 0 ? responses.shift()! : true;
      },
      onDetected: () => {},
      onSourceClosed: (event) => {
        closed.push(event);
      },
    });

    pty.emitData('ready http://localhost:3000/\n');
    return { pty, closed, probeTimes, stop };
  }

  it('probes at the fast cadence until the first success, then relaxes to steady-state', async () => {
    // Server still starting: one failed probe, then up.
    const { probeTimes, closed, stop } = probeHarness([false, true, true, true]);

    await vi.advanceTimersByTimeAsync(PROBE_FAST_INTERVAL_MS);
    expect(probeTimes).toEqual([0, PROBE_FAST_INTERVAL_MS]);

    // After the first success, nothing fires for the rest of the steady interval…
    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS - 1);
    expect(probeTimes).toHaveLength(2);

    // …then the steady-state probe lands.
    await vi.advanceTimersByTimeAsync(1);
    expect(probeTimes).toEqual([
      0,
      PROBE_FAST_INTERVAL_MS,
      PROBE_FAST_INTERVAL_MS + PROBE_STEADY_INTERVAL_MS,
    ]);
    expect(closed).toEqual([]);
    stop();
  });

  it('a server that is up immediately is confirmed by the instant first probe', async () => {
    const { probeTimes, stop } = probeHarness([true, true]);

    await vi.advanceTimersByTimeAsync(0);
    expect(probeTimes).toEqual([0]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toEqual([0, PROBE_STEADY_INTERVAL_MS]);
    stop();
  });

  it('snaps back to the fast cadence on a failure so the closing failure lands ~1 s later', async () => {
    // Healthy at 0 and 15 s, dies before 30 s: fail at 30 s, closing fail at 31 s.
    const { probeTimes, closed, stop } = probeHarness([true, true, false, false]);

    await vi.advanceTimersByTimeAsync(2 * PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS);
    expect(probeTimes).toEqual([
      0,
      PROBE_STEADY_INTERVAL_MS,
      2 * PROBE_STEADY_INTERVAL_MS,
      2 * PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS,
    ]);
    expect(closed).toEqual([
      {
        reason: 'local-probe-failed',
        server: { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' },
      },
    ]);
    stop();
  });

  it('recovers to the steady cadence after a transient single failure', async () => {
    const { probeTimes, closed, stop } = probeHarness([true, false, true, true]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS);
    expect(probeTimes).toEqual([
      0,
      PROBE_STEADY_INTERVAL_MS,
      PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS,
    ]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toHaveLength(4);
    expect(probeTimes[3]).toBe(
      PROBE_STEADY_INTERVAL_MS + PROBE_FAST_INTERVAL_MS + PROBE_STEADY_INTERVAL_MS
    );
    expect(closed).toEqual([]);
    stop();
  });

  it('does not re-detect a closed URL from retained output', async () => {
    const pty = fakePty();
    const detected: DetectedPreviewUrl[] = [];
    const closed: PreviewSourceClosed[] = [];
    const stop = wireTerminalUrlDetector({
      pty,
      portProbe: async () => false,
      onDetected: (server) => {
        detected.push(server);
      },
      onSourceClosed: (event) => {
        closed.push(event);
      },
    });

    pty.emitData('ready http://localhost:3000/\n');
    await vi.advanceTimersByTimeAsync(PROBE_FAST_INTERVAL_MS);
    expect(detected).toHaveLength(1);
    expect(closed).toEqual([
      {
        reason: 'local-probe-failed',
        server: { protocol: 'http:', host: 'localhost', port: 3000, urlPath: '/' },
      },
    ]);

    pty.emitData('$ ');
    expect(detected).toHaveLength(1);

    pty.emitData('ready http://localhost:3000/\n');
    expect(detected).toHaveLength(2);
    stop();
  });

  it('does not clear a newer pending match when pruning a failed probe', async () => {
    const pty = fakePty();
    const onDetected = vi.fn<(server: DetectedPreviewUrl) => void>();
    const stop = wireTerminalUrlDetector({ pty, portProbe: async () => false, onDetected });
    pty.emitData('http://localhost:3000/\n');
    await vi.advanceTimersByTimeAsync(PROBE_FAST_INTERVAL_MS - 1);
    pty.emitData('http://localhost:51');
    await vi.advanceTimersByTimeAsync(1);
    pty.emitData('73/app\n');
    expect(onDetected.mock.calls.map(([url]) => url.port)).toEqual([3000, 5173]);
    stop();
  });

  it('stops probing on pty exit', async () => {
    const { pty, probeTimes, closed } = probeHarness([true, true, true]);

    await vi.advanceTimersByTimeAsync(PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toHaveLength(2);

    pty.emitExit();
    await vi.advanceTimersByTimeAsync(10 * PROBE_STEADY_INTERVAL_MS);
    expect(probeTimes).toHaveLength(2);
    expect(closed).toEqual([{ reason: 'pty-exit' }]);
  });
});
