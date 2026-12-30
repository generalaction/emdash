import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { pluginRegistry } from '../registry';
import { createMemoryFs } from '../testing/memory-fs';
import { mockHookEndpoint } from '../testing/mock-hook-endpoint';
import { buildLoopbackHookPost, HOOK_DEADLINE_MS } from './loopback-hook-post';

type PostToEmdash = (hook: {
  port: string;
  token: string;
  ptyId: string;
  type: string;
  body: unknown;
}) => Promise<void>;

async function loadPost(): Promise<PostToEmdash> {
  const source = `import net from 'node:net';\n${buildLoopbackHookPost('Test')}export { postToEmdash };`;
  const encoded = Buffer.from(source).toString('base64');
  const module = await import(`data:text/javascript;base64,${encoded}#${crypto.randomUUID()}`);
  return module.postToEmdash;
}

const hook = { port: '9876', token: 'nonce', ptyId: 'pty-1', type: 'stop', body: {} };

describe('postToEmdash', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['abc', '', '0', '-1', '1.5', '65536', '99999'])(
    'makes no request to port %j',
    async (port) => {
      const { connect } = mockHookEndpoint();
      await (
        await loadPost()
      )({ ...hook, port });
      expect(connect).not.toHaveBeenCalled();
    }
  );

  it.each([
    { token: 'nonce\r\nX-Injected: 1' },
    { ptyId: 'pty\nX-Injected: 1' },
    { type: 'stop\r\n\r\n' },
  ])('makes no request with a header value that could add lines: %j', async (override) => {
    const { connect } = mockHookEndpoint();
    await (
      await loadPost()
    )({ ...hook, ...override });
    expect(connect).not.toHaveBeenCalled();
  });

  it('closes the connection and clears its timer once Emdash answers', async () => {
    const endpoint = mockHookEndpoint();
    const post = await loadPost();
    vi.useFakeTimers();
    await post(hook);
    expect(endpoint.requests[0]?.isClosed()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives up on a silent endpoint at the deadline and closes the connection', async () => {
    const endpoint = mockHookEndpoint('hangs');
    const post = await loadPost();
    vi.useFakeTimers();
    const settled = vi.fn();
    void post(hook).then(settled);

    await vi.advanceTimersByTimeAsync(HOOK_DEADLINE_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    expect(endpoint.requests[0]?.isClosed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toHaveBeenCalledOnce();
    expect(endpoint.requests[0]?.isClosed()).toBe(true);
  });

  it('resolves when connecting throws or the body cannot be serialized', async () => {
    const post = await loadPost();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(post({ ...hook, body: circular })).resolves.toBeUndefined();

    vi.spyOn(net, 'connect').mockImplementation(() => {
      throw new Error('connect failed');
    });
    await expect(post(hook)).resolves.toBeUndefined();
  });
});

const MESSAGE = 'héllo 🚀 "quoted"\n';

/**
 * Runs the installed plugin files it is given in one agent-like process. Each plugin gets one event
 * carrying MESSAGE, with its file name as the PTY id, and the process prints how long each took to
 * settle. It then exits by itself unless a plugin keeps it alive.
 */
const DRIVER = `
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const MESSAGE = ${JSON.stringify(MESSAGE)};

async function sendEvent(plugin) {
  if (plugin.EmdashNotifications) {
    const { event } = await plugin.EmdashNotifications();
    return () => event({ event: { type: 'session.error', properties: { error: MESSAGE } } });
  }
  const handlers = new Map();
  plugin.default({ on: (name, handler) => handlers.set(name, handler) });
  const amp = handlers.get('session.start');
  if (amp) return () => amp({ thread: { id: MESSAGE } });
  return () =>
    handlers.get('session_start')({}, { sessionManager: { getSessionFile: () => MESSAGE } });
}

const settled = [];
for (const file of process.argv.slice(2)) {
  const send = await sendEvent(await import(pathToFileURL(file).href));
  // Plugins read the environment when the event arrives, before their first await.
  process.env.EMDASH_PTY_ID = basename(file);
  const start = performance.now();
  settled.push(send().then(() => performance.now() - start));
}
console.log(JSON.stringify(await Promise.all(settled)));
`;

/** Runs every installed plugin file in a real Node process against real sockets. */
describe('installed hook plugins', () => {
  const PLUGIN_IDS = [
    'opencode',
    'kilocode',
    'mimocode',
    'amp',
    'oh-my-pi',
    'pi',
    'prime-agent',
  ] as const;
  const HOOKS = {
    opencode: { type: 'error', body: { title: 'OpenCode error', message: MESSAGE } },
    kilocode: { type: 'error', body: { title: 'Kilo error', message: MESSAGE } },
    mimocode: { type: 'error', body: { title: 'MiMo Code error', message: MESSAGE } },
    amp: { type: 'session', body: { session_id: MESSAGE } },
    'oh-my-pi': { type: 'session', body: { providerSessionId: MESSAGE } },
    pi: { type: 'session', body: { providerSessionId: MESSAGE } },
    'prime-agent': { type: 'session', body: { providerSessionId: MESSAGE } },
  };

  const files: string[] = [];
  const cleanups: Array<() => void> = [];
  let dir: string;
  let driver: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'emdash-hook-plugins-'));
    driver = join(dir, 'driver.mjs');
    await writeFile(driver, DRIVER);
    for (const id of PLUGIN_IDS) {
      const fs = createMemoryFs();
      const plugins = pluginRegistry.get(id)!.behavior.plugins!;
      const [path] = await plugins.installPlugin(fs, { kind: 'global' });
      const file = join(dir, id + path.slice(path.lastIndexOf('.')));
      await writeFile(file, (await fs.read(path))!);
      files.push(file);
    }
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  afterAll(() => rm(dir, { recursive: true, force: true }));

  async function listen(server: net.Server): Promise<number> {
    const sockets = new Set<net.Socket>();
    server.on('connection', (socket: net.Socket) => sockets.add(socket));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      server.close();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  /** A hook server that records each hook by PTY id and leaves the answer to `respond`. */
  async function startHookServer(respond: (res: http.ServerResponse) => void) {
    const received: Record<string, { token: unknown; type: unknown; body: unknown }> = {};
    const port = await listen(
      http.createServer((req, res) => {
        if (req.method !== 'POST' || req.url !== '/hook') return void res.writeHead(404).end();
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const id = String(req.headers['x-emdash-pty-id']).replace(/\.[jt]s$/, '');
          received[id] = {
            token: req.headers['x-emdash-token'],
            type: req.headers['x-emdash-event-type'],
            body: JSON.parse(Buffer.concat(chunks).toString()),
          };
          respond(res);
        });
      })
    );
    return { port, received };
  }

  async function runPlugins(port: number, env: NodeJS.ProcessEnv = {}) {
    const child = spawn(process.execPath, [driver, ...files], {
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        EMDASH_HOOK_PORT: String(port),
        EMDASH_HOOK_NONCE: 'nonce',
        ...env,
      },
      timeout: 10_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    const settledMs = JSON.parse(stdout) as number[];
    expect(settledMs).toHaveLength(PLUGIN_IDS.length);
    return settledMs;
  }

  const DELIVERED = Object.fromEntries(
    Object.entries(HOOKS).map(([id, sent]) => [id, { token: 'nonce', ...sent }])
  );

  it('bypass a proxy that Node takes from the environment', async () => {
    let proxied = '';
    const proxyPort = await listen(
      net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('data', (chunk) => {
          proxied += chunk;
          // Let a tunnelled request through to the assertion as well.
          if (String(chunk).startsWith('CONNECT')) socket.write('HTTP/1.1 200 OK\r\n\r\n');
          else socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        });
      })
    );
    const { port, received } = await startHookServer((res) => res.end());
    const proxy = `http://127.0.0.1:${proxyPort}`;

    await runPlugins(port, {
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxy,
      http_proxy: proxy,
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      ALL_PROXY: proxy,
      all_proxy: proxy,
      NO_PROXY: undefined,
      no_proxy: undefined,
    });

    expect(proxied).not.toMatch(/x-emdash-token/i);
    expect(received).toEqual(DELIVERED);
  });

  it('give up on a server that never answers at the deadline', async () => {
    const { port, received } = await startHookServer(() => {});

    const settledMs = await runPlugins(port);

    expect(received).toEqual(DELIVERED);
    expect(Math.min(...settledMs)).toBeGreaterThanOrEqual(HOOK_DEADLINE_MS - 50);
    expect(Math.max(...settledMs)).toBeLessThan(HOOK_DEADLINE_MS + 2_000);
  });

  it('do not wait for a response body that never ends', async () => {
    const { port, received } = await startHookServer((res) => {
      res.writeHead(200);
      res.write('partial');
    });

    const settledMs = await runPlugins(port);

    expect(received).toEqual(DELIVERED);
    expect(Math.max(...settledMs)).toBeLessThan(HOOK_DEADLINE_MS - 50);
  });

  it('exit cleanly when nothing listens on the port', async () => {
    const server = net.createServer();
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));

    const settledMs = await runPlugins(port);

    expect(Math.max(...settledMs)).toBeLessThan(HOOK_DEADLINE_MS - 50);
  });
});
