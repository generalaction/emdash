import net from 'node:net';
import { recordSpawn } from '@emdash/shared/perf';
import { stripBelTerminatedOsc } from '@emdash/shared/util';
import { normalizeTerminalHttpUrl } from '#services/preview-detection/api';

/**
 * Adaptive probe cadence: fast (1 s) until the port first responds — a
 * just-detected server may still be starting — and again after any failure so
 * the second, closing failure lands within ~1 s. Steady-state (15 s) while
 * the server stays up, cutting probe cost 60 → 4 probes/minute per URL.
 */
export const PROBE_FAST_INTERVAL_MS = 1_000;
export const PROBE_STEADY_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 500;
const PROBE_FAILURES_TO_CLOSE = 2;
const URL_PATTERN =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[[0-9a-f:]+\])(?::\d{2,5})?(?:\/\S*)?/gi;
const MAX_BUFFER = 4096;

export type PreviewServerProtocol = 'http:' | 'https:';
export type DirectPreviewServerHost = 'localhost' | '127.0.0.1' | '::1';

export type DetectedPreviewUrl = {
  protocol: PreviewServerProtocol;
  host: DirectPreviewServerHost;
  port: number;
  urlPath: string;
};

export type PreviewSourceClosed =
  | { reason: 'pty-exit' }
  | { reason: 'local-probe-failed'; server: DetectedPreviewUrl };

export type TerminalOutputSource = {
  onData(handler: (data: string) => void): void;
  onExit(handler: () => void): void;
};

export type TerminalPortProbe = (host: string, port: number) => Promise<boolean>;

export function wireTerminalUrlDetector({
  pty,
  probeLocalPorts = true,
  portProbe = isPortOpen,
  onDetected,
  onSourceClosed,
}: {
  pty: TerminalOutputSource;
  probeLocalPorts?: boolean;
  portProbe?: TerminalPortProbe;
  onDetected: (server: DetectedPreviewUrl) => void | Promise<void>;
  onSourceClosed?: (event: PreviewSourceClosed) => void | Promise<void>;
}): () => void {
  let buffer = '';
  let stopped = false;
  const detected = new Map<string, DetectedPreviewUrl>();
  const stopProbes = new Map<string, () => void>();

  const stopAllProbes = () => {
    for (const stop of stopProbes.values()) stop();
    stopProbes.clear();
  };

  const stop = () => {
    stopped = true;
    buffer = '';
    stopAllProbes();
  };

  pty.onExit(() => {
    if (stopped) return;
    stop();
    void onSourceClosed?.({ reason: 'pty-exit' });
  });

  pty.onData((chunk) => {
    if (stopped) return;
    buffer += chunk;
    if (buffer.length > MAX_BUFFER) {
      buffer = buffer.slice(-MAX_BUFFER);
    }

    const clean = stripTerminalControls(buffer);
    for (const match of clean.matchAll(URL_PATTERN)) {
      const parsed = parsePreviewUrl(match[0]);
      if (!parsed) continue;

      const key = detectedKey(parsed);
      if (detected.has(key)) continue;

      detected.set(key, parsed);
      void onDetected(parsed);

      if (probeLocalPorts) {
        stopProbes.set(
          key,
          startProbe(parsed, portProbe, () => {
            stopProbes.delete(key);
            detected.delete(key);
            buffer = '';
            void onSourceClosed?.({ reason: 'local-probe-failed', server: parsed });
          })
        );
      }
    }
  });

  return stop;
}

// stripBelTerminatedOsc replaces /\x1b\][^\x07]*\x07/g, which is quadratic on output such as
// `ESC ] x` repeated with no BEL. The other passes are linear. Carriage returns are removed
// before the OSC passes here, unlike in the scripts runtime; the order affects the result.
export function stripTerminalControls(value: string): string {
  const withoutCsi = value.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\r/g, '');
  return stripBelTerminatedOsc(withoutCsi).replace(/\x1b\][^\x1b]*\x1b\\/g, '');
}

function parsePreviewUrl(raw: string): DetectedPreviewUrl | null {
  try {
    const url = new URL(normalizeTerminalHttpUrl(raw));
    const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
    const host = normalizeHost(url.hostname);
    if (!host) return null;
    const port = Number(url.port) || (protocol === 'https:' ? 443 : 80);
    const urlPath = `${url.pathname || '/'}${url.search}${url.hash}`;
    return { protocol, host, port, urlPath };
  } catch {
    return null;
  }
}

function normalizeHost(host: string): DirectPreviewServerHost | null {
  if (host === 'localhost') return 'localhost';
  if (host === '127.0.0.1' || host === '0.0.0.0') return '127.0.0.1';
  if (host === '[::1]') return '::1';
  return null;
}

function detectedKey(server: DetectedPreviewUrl): string {
  return `${server.protocol}:${server.port}`;
}

function isPortOpen(host: string, port: number): Promise<boolean> {
  recordSpawn('probe');
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function startProbe(
  server: DetectedPreviewUrl,
  portProbe: TerminalPortProbe,
  onClosed: () => void
): () => void {
  let stopped = false;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async () => {
    if (stopped) return;
    const open = await portProbe(server.host, server.port);
    if (stopped) return;
    if (open) {
      consecutiveFailures = 0;
    } else {
      consecutiveFailures++;
      if (consecutiveFailures >= PROBE_FAILURES_TO_CLOSE) {
        stopped = true;
        onClosed();
        return;
      }
    }
    timer = setTimeout(
      () => {
        void tick();
      },
      open ? PROBE_STEADY_INTERVAL_MS : PROBE_FAST_INTERVAL_MS
    );
  };

  timer = setTimeout(() => {
    void tick();
  }, 0);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
