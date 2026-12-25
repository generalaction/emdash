import crypto from 'node:crypto';
import http from 'node:http';
import type { Logger } from '@emdash/shared/logger';
import type { HookHandler, HookServerHandle } from './types';

export class TuiHookServer {
  private server: http.Server | null = null;
  private port = 0;
  private token = '';
  private starting: Promise<HookServerHandle> | null = null;
  private cancelStart: (() => void) | null = null;

  constructor(
    private readonly handler: HookHandler,
    private readonly logger: Logger
  ) {}

  async ensureStarted(): Promise<HookServerHandle> {
    if (this.server && this.port > 0) return { port: this.port, token: this.token };
    if (this.starting) return this.starting;

    const token = crypto.randomUUID();
    this.token = token;
    const server = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/hook') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers['x-emdash-token'] !== token) {
        this.logger.warn('TuiHookServer: rejected request with invalid token');
        res.writeHead(403);
        res.end();
        return;
      }

      let body = '';
      let bodyBytes = 0;
      req.setEncoding('utf8');
      req.on('data', (chunk: string) => {
        bodyBytes += Buffer.byteLength(chunk, 'utf8');
        if (bodyBytes > 1_000_000) {
          req.destroy();
          return;
        }
        body += chunk;
      });

      req.on('end', () => {
        const ptyId = String(req.headers['x-emdash-pty-id'] || '');
        const type = String(req.headers['x-emdash-event-type'] || '');
        if (!ptyId || !type) {
          this.logger.warn('TuiHookServer: malformed request: missing ptyId or type headers');
          res.writeHead(400);
          res.end();
          return;
        }
        this.handler({ ptyId, type, body })
          .then(() => {
            res.writeHead(200);
            res.end();
          })
          .catch((error) => {
            this.logger.warn('TuiHookServer: handler error', { error: String(error) });
            res.writeHead(500);
            res.end();
          });
      });
    });

    this.server = server;
    const starting = new Promise<HookServerHandle>((resolve, reject) => {
      this.cancelStart = () => reject(new Error('Hook server stopped'));
      server.listen(0, '127.0.0.1', () => {
        if (this.server !== server) return;
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        this.logger.info('TuiHookServer: started', { port: this.port });
        resolve({ port: this.port, token });
      });
      // `on`, not `once`: a listening server can emit `error` again (e.g. accept EMFILE), and an
      // `error` event with no listener throws.
      server.on('error', (error) => {
        if (this.server !== server) return;
        if (this.port > 0) {
          this.logger.warn('TuiHookServer: listening server error', { error: String(error) });
          return;
        }
        this.logger.error('TuiHookServer: failed to start', { error: String(error) });
        this.server = null;
        this.port = 0;
        // Clear synchronously so a start requested before `finally` runs gets a fresh server
        // rather than this rejected promise.
        this.token = '';
        this.starting = null;
        this.cancelStart = null;
        reject(error);
      });
    });
    const pending = starting.finally(() => {
      if (this.starting === pending) {
        this.starting = null;
        this.cancelStart = null;
      }
    });
    this.starting = pending;

    return this.starting;
  }

  stop(): void {
    const server = this.server;
    this.server = null;
    this.port = 0;
    this.token = '';
    this.cancelStart?.();
    this.cancelStart = null;
    this.starting = null;
    server?.close();
  }
}
