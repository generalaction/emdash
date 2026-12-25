import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  flushLogWrites,
  getDiagnosticLogAttachment,
  initializeFileLogger,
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

describe('diagnostic attachment', () => {
  it('redacts the diagnostic log attachment', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'emdash-diagnostic-log-test-'));
    const logFile = join(dir, 'emdash.log');
    process.env.EMDASH_LOG_FILE = logFile;
    initializeFileLogger();
    onTestFinished(() => {
      delete process.env.EMDASH_LOG_FILE;
    });

    writeRendererLogEntry({
      level: 'error',
      source: 'renderer',
      input: [`token ghp_${'a'.repeat(36)}`],
    });
    await flushLogWrites();

    await expect(getDiagnosticLogAttachment()).resolves.toMatchObject({
      filename: 'emdash-diagnostics.log',
      mimeType: 'text/plain',
      content: expect.stringContaining('[REDACTED_GITHUB_TOKEN]'),
    });
  });
});
