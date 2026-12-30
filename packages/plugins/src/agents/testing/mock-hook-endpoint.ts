import { EventEmitter } from 'node:events';
import net from 'node:net';
import { expect, vi } from 'vitest';

/** A hook POST as the endpoint reads it off the socket. */
export type HookRequest = {
  host: unknown;
  port: unknown;
  requestLine: string;
  headers: Record<string, string>;
  /** The `X-Emdash-Event-Type` header. */
  type: string;
  body: unknown;
  /** Whether the plugin has closed the connection. */
  isClosed: () => boolean;
};

/** `ok` answers, `rejects` refuses the connection, `hangs` never answers; a function answers when it resolves. */
export type HookEndpointMode =
  | 'ok'
  | 'rejects'
  | 'hangs'
  | ((request: HookRequest) => Promise<void>);

class FakeSocket extends EventEmitter {
  destroyed = false;

  constructor(private readonly onWrite: (data: string) => void) {
    super();
  }

  write(data: string): boolean {
    this.onWrite(data);
    return true;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    queueMicrotask(() => this.emit('close'));
    return this;
  }
}

function parseRequest(data: string): Pick<HookRequest, 'requestLine' | 'headers' | 'body'> {
  const end = data.indexOf('\r\n\r\n');
  const [requestLine, ...lines] = data.slice(0, end).split('\r\n');
  const headers = Object.fromEntries(
    lines.map((line) => {
      const colon = line.indexOf(': ');
      return [line.slice(0, colon), line.slice(colon + 2)];
    })
  );
  const body = data.slice(end + 4);
  expect(headers['Content-Length']).toBe(String(Buffer.byteLength(body)));
  return { requestLine, headers, body: JSON.parse(body) };
}

/** Replaces `net.connect`, which the hook plugins post through. Undo it with `vi.restoreAllMocks()`. */
export function mockHookEndpoint(initialMode: HookEndpointMode = 'ok') {
  let mode = initialMode;
  const requests: HookRequest[] = [];

  const connect = vi.spyOn(net, 'connect').mockImplementation(((options: net.TcpNetConnectOpts) => {
    const socket: FakeSocket = new FakeSocket((data) => {
      const parsed = parseRequest(data);
      const request: HookRequest = {
        ...parsed,
        host: options.host,
        port: options.port,
        type: parsed.headers['X-Emdash-Event-Type'],
        isClosed: () => socket.destroyed,
      };
      requests.push(request);

      if (mode === 'hangs') return;
      if (mode === 'rejects') {
        queueMicrotask(() => socket.emit('error', new Error('connect ECONNREFUSED')));
        return;
      }
      const answered = mode === 'ok' ? Promise.resolve() : mode(request);
      void answered.then(() => socket.emit('data', Buffer.from('HTTP/1.1 200 OK\r\n\r\n')));
    });
    return socket;
  }) as unknown as typeof net.connect);

  return {
    connect,
    requests,
    hookTypes: () => requests.map(({ type }) => type),
    setMode(next: HookEndpointMode) {
      mode = next;
    },
    reset(next: HookEndpointMode) {
      requests.length = 0;
      mode = next;
    },
  };
}
