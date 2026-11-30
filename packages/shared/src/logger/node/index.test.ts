import { describe, expect, it } from 'vitest';
import { getCurrentLogger, log, runWithLogger, setRootLogger } from '../context';
import { noopLogger } from '../noop';
import { redactAll } from '../redact';
import { createPinoLogger, initProcessLogging } from './index';

describe('initProcessLogging', () => {
  it('sets the process logger as the ambient root logger', async () => {
    const writes: string[] = [];
    const destination = {
      write(line: string) {
        writes.push(line);
        return true;
      },
    };

    const logger = initProcessLogging({
      name: 'test-runtime',
      env: { EMDASH_LOG_LEVEL: 'debug' },
      destination,
    });

    expect(getCurrentLogger()).toBe(logger);

    log.info('ready', { runtimeId: 'r1' });
    await runWithLogger(logger.child({ scope: 'child' }), async () => {
      await Promise.resolve();
      log.debug('scoped');
    });

    expect(writes.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: 'info',
        msg: 'ready',
        proc: 'test-runtime',
        runtimeId: 'r1',
      }),
      expect.objectContaining({
        level: 'debug',
        msg: 'scoped',
        proc: 'test-runtime',
        scope: 'child',
      }),
    ]);

    setRootLogger(noopLogger);
  });

  it('redacts each line before the destination when given a redact function', () => {
    const writes: string[] = [];
    const destination = { write: (line: string) => void writes.push(line) };
    const logger = initProcessLogging({ name: 'test-server', destination, redact: redactAll });

    logger.warn('remote: Authorization: Digest username="fake", response="fakeresponse"\nnext', {
      chunk: 'Proxy-Authorization: NTLM fakentlm',
    });

    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toMatch(/fakeresponse|fakentlm/);
    expect(JSON.parse(writes[0])).toMatchObject({
      msg: 'remote: Authorization: [REDACTED]\nnext',
      chunk: 'Proxy-Authorization: [REDACTED]',
    });

    setRootLogger(noopLogger);
  });
});

describe('createPinoLogger structural redaction', () => {
  it('redacts deep fields, JSON strings, and credential header pairs before writing', () => {
    const writes: string[] = [];
    const logger = createPinoLogger({
      destination: { write: (line) => void writes.push(line) },
      bindings: { initial: { request: { sessionToken: 'base-value' } } },
    }).child({ child: { request: { clientSecret: 'child-value' } } });
    const encode = (value: unknown) => JSON.stringify(JSON.stringify(JSON.stringify(value)));
    const data = {
      error: { config: { sessionToken: 'deep-value', tokenCount: 4, tokenizer: 'kept' } },
      serialized: encode({ password: 'encoded-value' }),
      headers: [
        { name: 'Authorization', comment: 'first', value: 'Digest first-value' },
        [[{ value: 'Digest nested-value', comment: 'second', name: 'Proxy-Authorization' }]],
        { name: 'Content-Type', value: 'text/plain' },
      ],
    };

    logger.warn(encode({ password: 'message-value' }), data);

    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0])).toMatchObject({
      initial: { request: { sessionToken: '[REDACTED]' } },
      child: { request: { clientSecret: '[REDACTED]' } },
      error: { config: { sessionToken: '[REDACTED]', tokenCount: 4, tokenizer: 'kept' } },
      serialized: encode({ password: '[REDACTED]' }),
      headers: [
        { name: 'Authorization', comment: 'first', value: '[REDACTED]' },
        [[{ value: '[REDACTED]', comment: 'second', name: 'Proxy-Authorization' }]],
        { name: 'Content-Type', value: 'text/plain' },
      ],
      msg: encode({ password: '[REDACTED]' }),
    });
    expect(data.error.config.sessionToken).toBe('deep-value');
  });

  it('cuts array and object cycles and skips credential getters', () => {
    const writes: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void writes.push(line) } });
    const array: unknown[] = [];
    array.push(array);
    const fields: Record<string, unknown> = {
      array,
      get password() {
        throw new Error('credential getter must never run');
      },
    };
    fields.self = fields;

    logger.warn('cycles', fields);

    expect(JSON.parse(writes[0])).toMatchObject({
      array: ['[Circular]'],
      password: '[REDACTED]',
      self: '[Circular]',
    });
  });

  it('withholds the message and fields if the walk fails', () => {
    const writes: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void writes.push(line) } });
    const fields = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('cannot enumerate fields');
        },
      }
    );

    expect(() => logger.warn('original message', fields)).not.toThrow();
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]).msg).toContain('withheld because redaction failed');
    expect(writes[0]).not.toContain('original message');
  });

  it('keeps the fallback text scan when the walk exceeds its node budget', () => {
    const writes: string[] = [];
    const logger = createPinoLogger({
      destination: { write: (line) => void writes.push(redactAll(line)) },
    });

    logger.warn('Authorization: Digest fallback-value', { items: Array(5000).fill(0) });

    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]).msg).toBe('Authorization: [REDACTED]');
    expect(JSON.parse(writes[0]).items).toHaveLength(5000);
  });
});
