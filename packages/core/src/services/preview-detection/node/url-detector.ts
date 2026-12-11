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
/**
 * A URL can arrive split across PTY reads (`http://localhost:30` + `00/`), and its prefix already
 * matches URL_PATTERN with a wrong port or path. A URL only grows by non-whitespace characters,
 * so wait for a terminator or an idle interval, but never let progress output renew the hold
 * beyond two intervals from the first match.
 */
export const URL_SETTLE_MS = 100;
const URL_PATTERN =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[[0-9a-f:]+\])(?::\d{2,5})?(?:\/[^\s\x1b]*)?/gi;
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
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let pending: { start: number; deadline: number; server: DetectedPreviewUrl } | undefined;
  const styles = { boldPort: false };
  const detected = new Map<string, DetectedPreviewUrl>();
  const stopProbes = new Map<string, () => void>();

  const stopAllProbes = () => {
    for (const stop of stopProbes.values()) stop();
    stopProbes.clear();
  };

  const clearSettleTimer = () => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = undefined;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (pending) scan(true);
    buffer = '';
    clearSettleTimer();
    stopAllProbes();
  };

  pty.onExit(() => {
    if (stopped) return;
    stop();
    void onSourceClosed?.({ reason: 'pty-exit' });
  });

  // Only hold matches whose start survives the upcoming trim.
  const scan = (flush: boolean, trim = 0) => {
    const settledEnd = flush ? buffer.length : lastWhitespaceIndex(buffer);
    for (const match of buffer.matchAll(URL_PATTERN)) {
      const previous = match.index === pending?.start ? pending : undefined;
      const parsed = parsePreviewUrl(match[0]) ?? previous?.server;
      if (!parsed) continue;

      const key = detectedKey(parsed);
      if (detected.has(key)) continue;

      if (match.index >= trim && match.index + match[0].length > settledEnd) {
        pending = {
          start: match.index - trim,
          deadline: previous?.deadline ?? performance.now() + 2 * URL_SETTLE_MS,
          server: parsed,
        };
        return;
      }

      detected.set(key, parsed);
      void onDetected(parsed);

      if (probeLocalPorts && !stopped) {
        stopProbes.set(
          key,
          startProbe(parsed, portProbe, () => {
            stopProbes.delete(key);
            detected.delete(key);
            // Drop old detections, but keep a newer URL that's still being assembled.
            buffer = pending ? buffer.slice(pending.start) : '';
            if (pending) pending.start = 0;
            void onSourceClosed?.({ reason: 'local-probe-failed', server: parsed });
          })
        );
      }
    }
    pending = undefined;
  };

  pty.onData((chunk) => {
    if (stopped) return;
    buffer = stripTerminalControls(buffer + chunk, styles);

    clearSettleTimer();
    const trim = Math.max(0, buffer.length - MAX_BUFFER);
    scan(false, trim);
    buffer = buffer.slice(trim);
    if (pending && !stopped) {
      const remaining = pending.deadline - performance.now();
      if (remaining <= 0) {
        scan(true);
        return;
      }
      settleTimer = setTimeout(
        () => {
          settleTimer = undefined;
          if (!stopped) scan(true);
        },
        Math.min(URL_SETTLE_MS, remaining)
      );
      settleTimer.unref();
    }
  });

  return stop;
}

function lastWhitespaceIndex(value: string): number {
  for (let index = value.length - 1; index >= 0; index--) {
    if (/\s/.test(value[index]!)) return index;
  }
  return -1;
}

// stripBelTerminatedOsc replaces /\x1b\][^\x07]*\x07/g, which is quadratic on output such as
// `ESC ] x` repeated with no BEL. The other passes are linear. Carriage returns are removed
// before the OSC passes here, unlike in the scripts runtime; the order affects the result.
export function stripTerminalControls(value: string, styles?: { boldPort: boolean }): string {
  let from = 0;
  let prefix = '';
  const withoutCsi = value.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\r/g, (control, index: number) => {
    if (!styles) return '';
    const span = value.slice(from, index);
    from = index + control.length;
    const space = lastWhitespaceIndex(span);
    const word = space === -1 ? prefix + span : span.slice(space + 1);
    // Vite bolds just the port, even when it prints the slash/path in a later write.
    const url = control.endsWith('m') ? word.match(URL_PATTERN)?.at(-1) : undefined;
    const closesPort = styles.boldPort && control === '\x1b[22m' && /:\d{1,5}$/.test(word);
    styles.boldPort = control === '\x1b[1m' && url !== undefined && word.endsWith(`${url}:`);
    // Styling inside an unfinished scheme or host isn't a terminator. Only carry enough
    // lookbehind for a scheme and a complete loopback host (including expanded IPv6).
    if (control.endsWith('m') && (styles.boldPort || closesPort || !url)) {
      prefix = word.slice(-64);
      return '';
    }
    prefix = '';
    return ' ';
  });
  // Keep the boundary of an OSC even when its payload/terminator comes in a later read.
  const osc = styles ? withoutCsi.replace(/ ?(\x1b\])/g, ' $1') : withoutCsi;
  return stripBelTerminatedOsc(osc).replace(/\x1b\][^\x1b]*\x1b\\/g, '');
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
