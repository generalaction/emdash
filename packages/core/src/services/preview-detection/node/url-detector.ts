import net from 'node:net';
import { recordSpawn } from '@emdash/shared/perf';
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
 * A URL can arrive split across PTY reads (`http://localhost:30` + `00/`), and its prefix can
 * already be a loopback URL with a wrong port, path or host. A URL only grows by non-whitespace
 * characters, so wait for a terminator or an idle interval, but never let progress output renew the
 * hold beyond two intervals from the first match.
 */
export const URL_SETTLE_MS = 100;
/**
 * Matches every HTTP URL, loopback or not, so that its whole authority is judged and nothing inside
 * another URL is mistaken for a separate one. The host and port stop at quotes, brackets, commas and
 * other text that can follow a URL. An opening bracket after `:` is a port placeholder (`:<port>`).
 */
const URL_PATTERN = new RegExp(
  [
    /https?:\/\//.source,
    /(?:[^\s\x00-\x1f\x7f-\x9f/?#\\"<>`{}|^]*@)?/.source, // Userinfo: the host follows the last `@`.
    /(?:\[[0-9a-f:.]*\])?(?:[\w.~%!$&*+=:\p{L}\p{M}\p{N}-]|(?<=:)[<{[(])*/u.source,
    /(?:[/?#][^\s\x1b]*)?/.source,
  ].join(''),
  'giu'
);
/**
 * A loopback origin that ends where its URL's authority does: before a path, query or fragment, or
 * before trailing markup (`**http://localhost:3000**`). Non-ASCII text can directly follow a port,
 * but after a host it would continue an internationalized domain name.
 */
const LOOPBACK_ORIGIN = new RegExp(
  [
    /^https?:\/\/(?:[^/?#]*@)?/.source,
    /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[[0-9a-f:]+\])/.source,
    /(?:(?::\d+)?(?=[/?#]|[*_~.!&]*$)|:\d+(?=[^\x00-\x7f]))/.source,
  ].join(''),
  'iu'
);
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
  let pending: { start: number; deadline: number } | undefined;
  const controls = { tail: '' };
  const detected = new Map<string, DetectedPreviewUrl>();
  const stopProbes = new Map<string, () => void>();

  const stop = () => {
    stopped = true;
    buffer = '';
    pending = undefined;
    controls.tail = '';
    clearTimeout(settleTimer);
    for (const stopProbe of stopProbes.values()) stopProbe();
    stopProbes.clear();
  };

  pty.onExit(() => {
    if (stopped) return;
    stop();
    void onSourceClosed?.({ reason: 'pty-exit' });
  });

  // Only hold matches whose start survives the upcoming trim. Returns where to trim: a URL that
  // would lose its start is dropped whole, or a URL in its query would be left looking separate.
  const scan = (flush: boolean, trim = 0): number => {
    const settledEnd = flush ? buffer.length : lastWhitespaceIndex(buffer);
    for (const match of buffer.matchAll(URL_PATTERN)) {
      if (match.index < trim) trim = Math.max(trim, match.index + match[0].length);
      const parsed = parsePreviewUrl(match[0]);
      if (!parsed) continue;

      const key = detectedKey(parsed);
      if (detected.has(key)) continue;

      if (match.index >= trim && match.index + match[0].length > settledEnd) {
        pending = {
          start: match.index - trim,
          deadline:
            pending?.start === match.index
              ? pending.deadline
              : performance.now() + 2 * URL_SETTLE_MS,
        };
        return trim;
      }

      detected.set(key, parsed);
      void onDetected(parsed);
      if (stopped) return trim;

      if (probeLocalPorts) {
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
    return trim;
  };

  pty.onData((chunk) => {
    if (stopped) return;
    buffer += stripTerminalControls(chunk, controls);

    clearTimeout(settleTimer);
    buffer = buffer.slice(scan(false, Math.max(0, buffer.length - MAX_BUFFER)));
    if (pending) {
      const delay = Math.min(URL_SETTLE_MS, pending.deadline - performance.now());
      if (delay <= 0) scan(true);
      else {
        settleTimer = setTimeout(() => scan(true), delay);
        settleTimer.unref?.();
      }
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

// Match an OSC through its first BEL/ST *or end of input*: even repeated unterminated OSCs
// take one pass. Across reads keep only the introducer (and any half of ST), never the payload.
const TERMINAL_CONTROL = new RegExp(
  [
    /(?:\x1b\]|\x9d).*?(\x07|\x1b\\|\x9c|$)/.source,
    /(?:\x1b\[|\x9b)[0-?]*[ -/]*([@-~]|$)/.source,
    /\x1b[ -/]+([0-~]|$)/.source, // Intermediate-byte escapes, including charset designations.
    /(\x1b[=>]|[\x0e\x0f])|\x1b[78M]|\x1b$|\r/.source, // Keypad/shift vs. cursor controls.
  ].join('|'),
  'gs'
);

export function stripTerminalControls(value: string, stream?: { tail: string }): string {
  const boundary = stream ? ' ' : '';
  const text = stream ? stream.tail + value : value.replace(/\r/g, '');
  if (stream) stream.tail = '';
  return text.replace(
    TERMINAL_CONTROL,
    (
      control,
      oscEnd?: string,
      csiFinal?: string,
      designationFinal?: string,
      keypadOrShift?: string
    ) => {
      if (oscEnd === '') {
        if (!stream) return control;
        stream.tail = control.endsWith('\x1b') ? '\x1b]\x1b' : '\x1b]';
        return boundary;
      }
      if (csiFinal === '' || designationFinal === '' || control === '\x1b') {
        if (!stream) return control;
        // A designation needs only ESC and one intermediate to resume at the next byte.
        stream.tail = csiFinal === '' ? '\x1b[' : control.slice(0, 2);
        return '';
      }
      return csiFinal === 'm' || designationFinal || keypadOrShift ? '' : boundary;
    }
  );
}

function parsePreviewUrl(raw: string): DetectedPreviewUrl | null {
  const text = normalizeTerminalHttpUrl(raw);
  const origin = LOOPBACK_ORIGIN.exec(text)?.[0];
  if (!origin) return null;
  const rest = text.slice(origin.length);
  try {
    const url = new URL(/^[/?#]/.test(rest) ? text : origin);
    const protocol = url.protocol === 'https:' ? 'https:' : 'http:';
    const host = normalizeHost(url.hostname);
    if (!host || url.port === '0') return null;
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
  if (host === '[::1]' || host === '[::]') return '::1';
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
