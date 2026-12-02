import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  flushLogWrites,
  initializeFileLogger,
  redactDiagnosticLog,
  registerProcessErrorLogging,
  writeRendererLogEntry,
} from './file-logger';

vi.mock('electron', () => ({
  app: {
    exit: vi.fn(),
    getPath: vi.fn(() => tmpdir()),
    setAppLogsPath: vi.fn(),
  },
}));

describe('file transport output', () => {
  it('redacts renderer messages and structured fields before writing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-file-logger-test-'));
    const logFile = join(dir, 'emdash.log');
    process.env.EMDASH_LOG_FILE = logFile;

    const token = `ghp_${'a'.repeat(36)}`;
    writeRendererLogEntry({
      level: 'info',
      source: 'renderer',
      input: [`token is ${token}`],
    });
    await flushLogWrites();

    const written = await readFile(logFile, 'utf8');
    expect(written).not.toContain(token);
    expect(written).toContain('[REDACTED_GITHUB_TOKEN]');

    const encode = (value: unknown) => JSON.stringify(JSON.stringify(JSON.stringify(value)));
    const input = [
      encode({ password: 'encoded-value' }),
      {
        error: { config: { sessionToken: 'deep-value', tokenCount: 4 } },
        headers: [
          { name: 'Authorization', comment: 'first', value: 'Digest first-value' },
          [[{ value: 'Digest nested-value', comment: 'second', name: 'Proxy-Authorization' }]],
        ],
      },
    ];
    writeRendererLogEntry({ level: 'info', source: 'renderer', input });
    await flushLogWrites();

    const line = (await readFile(logFile, 'utf8')).trimEnd().split('\n').at(-1)!;
    expect(line).not.toMatch(/encoded-value|deep-value|first-value|nested-value/);
    expect(JSON.parse(line).data).toEqual([
      encode({ password: '[REDACTED]' }),
      {
        error: { config: { sessionToken: '[REDACTED]', tokenCount: 4 } },
        headers: [
          { name: 'Authorization', comment: 'first', value: '[REDACTED]' },
          [[{ value: '[REDACTED]', comment: 'second', name: 'Proxy-Authorization' }]],
        ],
      },
    ]);
  });

  it('keeps session ids readable, keeps the message of a withheld entry, drops oversized ones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-file-logger-test-'));
    const logFile = join(dir, 'emdash.log');
    process.env.EMDASH_LOG_FILE = logFile;
    initializeFileLogger();
    onTestFinished(() => {
      delete process.env.EMDASH_LOG_FILE;
    });
    // Serializable (so it passes the size check) but fails the walk, which reads a symbol.
    const failing = new Proxy(
      { a: 1 },
      {
        get(target, key) {
          if (typeof key === 'symbol') throw new Error('cannot read symbol');
          return Reflect.get(target, key);
        },
      }
    );

    writeRendererLogEntry({
      level: 'warn',
      source: 'renderer',
      input: ['session', { sessionId: 'sess-1', hasToken: true, config: { apiKey: 'key-value' } }],
    });
    const encoded = JSON.stringify(JSON.stringify(JSON.stringify({ password: 'ENCODED_SECRET' })));
    writeRendererLogEntry({
      level: 'warn',
      source: 'renderer',
      input: ['kept message', encoded, failing],
    });
    writeRendererLogEntry({
      level: 'warn',
      source: 'renderer',
      input: [
        {
          safe: 1,
          toJSON() {
            return { sessionToken: 'OWN_TOJSON_SECRET' };
          },
        },
      ],
    });
    writeRendererLogEntry({
      level: 'warn',
      source: 'renderer',
      input: [{ password: 'x'.repeat(70 * 1024), note: 'oversized-value' }],
    });
    await flushLogWrites();

    const lines = (await readFile(logFile, 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.join('\n')).not.toMatch(/ENCODED_SECRET|OWN_TOJSON_SECRET/);
    expect(JSON.parse(lines[2]).data).toEqual([{ safe: 1 }]);
    expect(JSON.parse(lines[0]).data[1]).toEqual({
      sessionId: 'sess-1',
      hasToken: true,
      config: { apiKey: '[REDACTED]' },
    });
    expect(JSON.parse(lines[1]).message).toMatch(/^kept message .*\[REDACTED: log fields withheld/);
    expect(JSON.parse(lines[1]).data).toHaveLength(3);
  });
});

describe('process error logging', () => {
  function registerUnhandledRejectionHandler(exitOnUnhandledRejection: () => boolean) {
    const before = new Set(process.listeners('unhandledRejection'));
    const beforeUncaught = new Set(process.listeners('uncaughtException'));
    const logger = { error: vi.fn() };
    registerProcessErrorLogging(logger, { exitOnUnhandledRejection });
    const added = process.listeners('unhandledRejection').filter((l) => !before.has(l));
    const addedUncaught = process
      .listeners('uncaughtException')
      .filter((l) => !beforeUncaught.has(l));
    onTestFinished(() => {
      for (const l of added) process.off('unhandledRejection', l);
      for (const l of addedUncaught) process.off('uncaughtException', l);
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    onTestFinished(() => exit.mockRestore());
    const reject = (reason: unknown) => {
      for (const l of added) l(reason, Promise.resolve());
    };
    return { reject, exit, logger };
  }

  it('logs but does not exit on an unhandled rejection while boot is in progress', async () => {
    const { reject, exit, logger } = registerUnhandledRejectionHandler(() => false);
    const timeout = new Error('Operation timed out after 30000ms');

    reject(timeout);
    await flushLogWrites();
    await new Promise((resolve) => setImmediate(resolve));

    expect(logger.error).toHaveBeenCalledWith('Unhandled rejection', timeout);
    expect(exit).not.toHaveBeenCalled();
  });

  it('exits on an unhandled rejection once boot has settled', async () => {
    const { reject, exit } = registerUnhandledRejectionHandler(() => true);

    reject(new Error('late failure'));

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
  });
});

describe('redactDiagnosticLog', () => {
  it('redacts common secrets in free-form text', () => {
    const redacted = redactDiagnosticLog(
      [
        'authorization: Bearer abc123',
        'api_key=super-secret-key',
        'token: ghp_123456',
        'password=hunter2',
        'sk-abcdefghijklmnopqrstuvwxyz123456',
      ].join('\n')
    );

    expect(redacted).toContain('authorization: [REDACTED]');
    expect(redacted).toContain('api_key=[REDACTED]');
    expect(redacted).toContain('token: [REDACTED]');
    expect(redacted).toContain('password=[REDACTED]');
    expect(redacted).toContain('[REDACTED_OPENAI_KEY]');
  });

  it('redacts secrets embedded in JSON-quoted values', () => {
    const redacted = redactDiagnosticLog(
      JSON.stringify({
        password: 'hunter2',
        api_key: 'super-secret-key',
        authorization: 'Bearer xyz',
        access_token: 'abc',
      })
    );

    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('super-secret-key');
    expect(redacted).not.toContain('Bearer xyz');
    expect(redacted).not.toContain('"abc"');
    expect(redacted).toContain('[REDACTED]');
  });

  it('redacts secrets embedded in escaped JSON-in-JSON strings', () => {
    const inner = JSON.stringify({ password: 'hunter2' });
    const outer = JSON.stringify({ message: inner });

    const redacted = redactDiagnosticLog(outer);

    expect(redacted).not.toContain('hunter2');
  });

  it('redacts vendor-specific tokens', () => {
    const redacted = redactDiagnosticLog(
      [
        'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        'glpat-aaaaaaaaaaaaaaaaaaaa',
        'AKIAABCDEFGHIJKLMNOP',
        'sk_live_aaaaaaaaaaaaaaaaaaaa',
        'sk-ant-aaaaaaaaaaaaaaaaaaaaaaaa',
        'xoxb-redacted-example-token',
        'eyJabcdefgh.eyJabcdefgh.signaturebits',
        'npm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ].join('\n')
    );

    expect(redacted).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(redacted).toContain('[REDACTED_GITLAB_TOKEN]');
    expect(redacted).toContain('[REDACTED_AWS_KEY]');
    expect(redacted).toContain('[REDACTED_STRIPE_KEY]');
    expect(redacted).toContain('[REDACTED_ANTHROPIC_KEY]');
    expect(redacted).toContain('[REDACTED_SLACK_TOKEN]');
    expect(redacted).toContain('[REDACTED_JWT]');
    expect(redacted).toContain('[REDACTED_NPM_TOKEN]');
  });

  it('redacts PEM private-key blocks', () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEAxyz...',
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');

    expect(redactDiagnosticLog(pem)).toBe('[REDACTED_PEM_BLOCK]');
  });

  it('redacts credentials in non-HTTPS DSNs', () => {
    const redacted = redactDiagnosticLog(
      [
        'postgres://admin:s3cret@db.internal/app',
        'mongodb://user:pass@cluster.example.com',
        'redis://default:topsecret@cache.local:6379',
      ].join('\n')
    );

    expect(redacted).toContain('postgres://[REDACTED_CREDENTIALS]@');
    expect(redacted).toContain('mongodb://[REDACTED_CREDENTIALS]@');
    expect(redacted).toContain('redis://[REDACTED_CREDENTIALS]@');
    expect(redacted).not.toContain('s3cret');
    expect(redacted).not.toContain('topsecret');
  });

  it('redacts common PII while keeping useful path shape', () => {
    const redacted = redactDiagnosticLog(
      [
        'email person@example.com',
        'mac /Users/alice/projects/emdash',
        'linux /home/bob/work/repo',
        'win C:\\Users\\carol\\repo',
        'ipv4 192.168.1.25',
        'ipv6 2001:0db8:85a3:0000:0000:8a2e:0370:7334',
        'macaddr aa:bb:cc:dd:ee:ff',
        'remote git@github.com',
        'url https://alice:secret@example.com/repo',
      ].join('\n')
    );

    expect(redacted).toContain('[REDACTED_EMAIL]');
    expect(redacted).toContain('/Users/[REDACTED_USER]/projects/emdash');
    expect(redacted).toContain('/home/[REDACTED_USER]/work/repo');
    expect(redacted).toContain('C:\\Users\\[REDACTED_USER]\\repo');
    expect(redacted).toContain('ipv4 [REDACTED_IP]');
    expect(redacted).toContain('ipv6 [REDACTED_IP]');
    expect(redacted).toContain('macaddr [REDACTED_MAC]');
    expect(redacted).toContain('git@[REDACTED_HOST]');
    expect(redacted).toContain('https://[REDACTED_CREDENTIALS]@example.com/repo');
  });
});
