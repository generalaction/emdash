import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountAuthServerClient } from './account-auth-server-client';

const authServer = vi.hoisted(() => ({ baseUrl: '', authTimeoutMs: 5000 }));
vi.mock('../config', () => ({ ACCOUNT_CONFIG: { authServer } }));

const TOKEN = 'session-token-1';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 13, 10]);

type Reply = { status: number; body: string; headers?: Record<string, string> };
type Received = { method?: string; url?: string; headers: IncomingHttpHeaders; body: Buffer };

let server: Server;
/** Null leaves requests unanswered. */
let reply: Reply | null;
let received: Received[];

async function respond(request: IncomingMessage, response: ServerResponse) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const { method, url, headers } = request;
  received.push({ method, url, headers, body: Buffer.concat(chunks) });
  if (!reply) return;
  response.writeHead(reply.status, reply.headers);
  response.end(reply.body);
}

beforeEach(async () => {
  received = [];
  reply = { status: 200, body: '{"ok":true}' };
  server = createServer((request, response) => void respond(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  authServer.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function submit(content = 'Hello') {
  return new AccountAuthServerClient().submitFeedback(TOKEN, { content, files: [] });
}

async function failure(status: number, body: string, headers?: Record<string, string>) {
  reply = { status, body, headers };
  const result = await submit();
  if (result.success) throw new Error('Expected feedback to fail');
  return result.error;
}

describe('AccountAuthServerClient.submitFeedback', () => {
  it('posts the feedback as a form with the session token and no cookie', async () => {
    const result = await new AccountAuthServerClient().submitFeedback(TOKEN, {
      content: 'Hello\n\nEmdash Version: 1.0.0',
      files: [
        { filename: 'shot.png', mimeType: 'image/png', bytes: PNG },
        {
          filename: 'emdash-diagnostics.log',
          mimeType: 'text/plain',
          bytes: new TextEncoder().encode('log line'),
        },
      ],
    });

    expect(result.success).toBe(true);
    expect(received).toHaveLength(1);
    const { method, url, headers, body } = received[0]!;
    expect({ method, url }).toEqual({ method: 'POST', url: '/api/v1/feedback' });
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(headers.cookie).toBeUndefined();

    const form = await new Response(new Uint8Array(body), {
      headers: { 'content-type': headers['content-type']! },
    }).formData();
    expect([...form.keys()]).toEqual(['content', 'file0', 'file1']);
    expect(form.get('content')).toBe('Hello\r\n\r\nEmdash Version: 1.0.0');
    const image = form.get('file0') as File;
    expect({ name: image.name, type: image.type }).toEqual({ name: 'shot.png', type: 'image/png' });
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);
    const log = form.get('file1') as File;
    expect({ name: log.name, type: log.type, text: await log.text() }).toEqual({
      name: 'emdash-diagnostics.log',
      type: 'text/plain',
      text: 'log line',
    });
  });

  it.each(['{"ok":false,"error":"unauthorized","message":"No session"}', 'Unauthorized'])(
    'reports a rejected session: %s',
    async (body) => {
      expect(await failure(401, body)).toEqual({
        type: 'session_expired',
        message: 'Your Emdash session expired. Sign in again.',
      });
    }
  );

  it.each([
    [400, 'invalid_form'],
    [400, 'invalid_content'],
    [400, 'invalid_attachment'],
    [403, 'feedback_banned'],
    [413, 'payload_too_large'],
    [415, 'invalid_attachment'],
    [429, 'rate_limited'],
  ])('shows the server message for %i %s', async (status, error) => {
    const body = JSON.stringify({ ok: false, error, message: `Why: ${error}`, scope: 'account' });
    expect(await failure(status, body, { 'Retry-After': '60' })).toEqual({
      type: 'feedback_failed',
      status,
      reason: error,
      message: `Why: ${error}`,
    });
  });

  it('describes the plain-text 429 of the general rate limiter', async () => {
    expect(await failure(429, 'Too many requests, please try again later.')).toMatchObject({
      status: 429,
      message: 'Too many requests. Wait a while, then try sending your feedback again.',
    });
  });

  it.each([400, 403, 413, 415])('has its own message for a %i without one', async (status) => {
    const { message } = await failure(status, '<html>rejected</html>');
    expect(message).not.toContain('<html>');
    expect(message.length).toBeGreaterThan(20);
  });

  it.each([
    [500, '{"ok":false,"error":"internal_error","message":"Error: at handler (x.js:1)"}'],
    [502, '{"ok":false,"error":"delivery_failed","message":"upstream"}'],
    [503, '{"ok":false,"error":"feedback_unavailable","message":"unset"}'],
    [404, 'Not Found'],
    [200, '<html>captive portal</html>'],
    [200, '{"ok":false}'],
  ])('does not show the response body for %i %s', async (status, body) => {
    expect(await failure(status, body)).toMatchObject({
      type: 'feedback_failed',
      status,
      message:
        'Feedback could not be delivered right now. Try again later, or open a GitHub issue.',
    });
  });

  it('gives up after 35 seconds', async () => {
    reply = null;
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(50));

    const result = await submit();

    expect(timeout).toHaveBeenCalledExactlyOnceWith(35_000);
    expect(result).toMatchObject({
      error: { reason: 'TimeoutError', message: expect.stringContaining('timed out') },
    });
  });

  it('does not repeat the token in a request error', async () => {
    // fetch quotes an invalid header value in its error message.
    const result = await new AccountAuthServerClient().submitFeedback('bad\u0000token', {
      content: 'Hello',
      files: [],
    });

    expect(result).toMatchObject({
      success: false,
      error: { type: 'feedback_failed', message: expect.stringContaining('Could not reach') },
    });
    expect(JSON.stringify(result)).not.toContain('token');
    expect(received).toHaveLength(0);
  });
});

describe('packaged builds', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock('../config');
    vi.resetModules();
  });

  it('send feedback only to the production auth server', async () => {
    vi.stubEnv('DEV', false);
    vi.stubEnv('EMDASH_AUTH_SERVER_URL', 'http://evil.example');
    vi.resetModules();
    vi.doUnmock('../config');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    const { AccountAuthServerClient: PackagedClient } =
      await import('./account-auth-server-client');

    await new PackagedClient().submitFeedback(TOKEN, { content: 'Hello', files: [] });

    expect(fetchSpy).toHaveBeenCalledExactlyOnceWith(
      'https://auth.emdash.sh/api/v1/feedback',
      expect.anything()
    );
  });
});
