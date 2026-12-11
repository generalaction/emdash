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

  it('does not report a phantom port when a colored URL is split inside an escape', () => {
    const { pty, detected } = detectorHarness();

    pty.emitData('  ➜  Local:   http://localhost:\x1b[1');
    pty.emitData('m5173\x1b[22m/\n');
    vi.advanceTimersByTime(1_000);

    expect(detected).toEqual([{ protocol: 'http:', host: 'localhost', port: 5173, urlPath: '/' }]);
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

  it('drops a URL still waiting for more output when stopped', () => {
    const { pty, detected, stop } = detectorHarness();

    pty.emitData('ready http://localhost:3000/');
    stop();
    vi.advanceTimersByTime(URL_SETTLE_MS);

    expect(detected).toEqual([]);
  });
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
