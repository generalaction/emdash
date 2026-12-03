import { describe, expect, it } from 'vitest';
import { getCurrentLogger, log, runWithLogger, setRootLogger } from '../context';
import { noopLogger } from '../noop';
import { prepareFields } from '../prepare';
import { redactAll } from '../redact';
import { FIELDS_WITHHELD } from '../redact-fields';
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

  it('withholds the fields but keeps the message if the walk fails', () => {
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
    expect(JSON.parse(writes[0])).toMatchObject({
      msg: 'original message',
      redaction: expect.stringContaining('withheld because redaction failed'),
    });
  });

  it('withholds the fields and keeps the message text scan when the walk exceeds its node budget', () => {
    const writes: string[] = [];
    const logger = createPinoLogger({
      destination: { write: (line) => void writes.push(redactAll(line)) },
    });

    logger.warn('Authorization: Digest fallback-value', { items: Array(5000).fill(0) });

    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]).msg).toBe('Authorization: [REDACTED]');
    expect(JSON.parse(writes[0]).items).toBeUndefined();
    expect(JSON.parse(writes[0]).redaction).toBe(FIELDS_WITHHELD);
  });

  it('writes non-plain values as prepareFields does, a buffer as a summary, without throwing', () => {
    const lines: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void lines.push(line) } });
    class Private {
      #secret = 'private-value';
      get password() {
        return this.#secret;
      }
      get label() {
        return this.#secret;
      }
    }
    class WithToJSON {
      toJSON() {
        return { sessionToken: 'tojson-value' };
      }
    }
    const values = {
      url: new URL('https://user:url-value@example.com/'),
      box: new Private(),
      nested: { url: new URL('https://example.com/'), box: new Private() },
      buffer: Buffer.from('hi'),
      date: new Date(0),
      custom: new WithToJSON(),
    };

    expect(() => logger.warn('values', values)).not.toThrow();
    expect(lines[0]).not.toMatch(/private-value|url-value|tojson-value/);
    expect(JSON.parse(lines[0])).toMatchObject({
      url: {},
      box: {},
      nested: { url: {}, box: {} },
      buffer: '[Buffer: 2 bytes]',
      date: {},
      custom: {},
    });
    expect(JSON.parse(lines[0])).toEqual(
      expect.objectContaining(
        JSON.parse(JSON.stringify(prepareFields({ ...values, buffer: '[Buffer: 2 bytes]' })))
      )
    );
  });

  it('drops a top-level __proto__ key and keeps a nested constructor key', () => {
    const lines: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void lines.push(line) } });

    expect(() => {
      logger.warn('proto', JSON.parse('{"__proto__":{"polluted":true},"ok":1}'));
      logger.child(JSON.parse('{"__proto__":{"polluted":true},"scope":"c"}')).warn('child');
      logger.warn('ctor', { nested: { constructor: { a: 1 } } });
    }).not.toThrow();
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ ok: 1, msg: 'proto' }),
      expect.objectContaining({ scope: 'c', msg: 'child' }),
      expect.objectContaining({ nested: { constructor: { a: 1 } }, msg: 'ctor' }),
    ]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(lines.join('')).not.toContain('polluted');
  });

  it('reads ordinary getters, marks a throwing one, and keeps shared references', () => {
    const lines: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void lines.push(line) } });
    const shared = { host: 'example.com' };
    const list = [1, 2];

    logger.warn('getters', {
      ok: 1,
      get label() {
        return 'lbl';
      },
      get broken(): unknown {
        throw new Error('getter failed');
      },
      a: shared,
      b: shared,
      x: list,
      y: list,
    });

    expect(JSON.parse(lines[0])).toMatchObject({
      ok: 1,
      label: 'lbl',
      broken: '[Unreadable]',
      a: { host: 'example.com' },
      b: { host: 'example.com' },
      x: [1, 2],
      y: [1, 2],
    });
  });

  it('withholds the fields of an over-budget line, keeping its message', () => {
    const lines: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void lines.push(line) } });

    logger.warn('over budget', { error: new Error('boom'), pad: new Array(5000).fill(0) });

    expect(JSON.parse(lines[0])).toMatchObject({ msg: 'over budget', redaction: FIELDS_WITHHELD });
    expect(JSON.parse(lines[0]).error).toBeUndefined();
  });

  it('writes an own toJSON object by its fields and redacts arrays under auth', () => {
    const lines: string[] = [];
    const logger = createPinoLogger({ destination: { write: (line) => void lines.push(line) } });

    logger.warn('x', {
      obj: {
        safe: 1,
        toJSON() {
          return { sessionToken: 'OWN_TOJSON_SECRET' };
        },
      },
      auth: ['PLAIN_SECRET'],
      credentials: ['Bearer SECRET'],
    });

    expect(lines[0]).not.toMatch(/OWN_TOJSON_SECRET|PLAIN_SECRET|Bearer SECRET/);
    expect(JSON.parse(lines[0])).toMatchObject({
      obj: { safe: 1 },
      auth: '[REDACTED]',
      credentials: '[REDACTED]',
    });
  });

  it('retries a failed write as withheld once, and rethrows when the destination is broken', () => {
    const lines: string[] = [];
    let failures = 1;
    const flaky = createPinoLogger({
      destination: {
        write(line) {
          if (failures-- > 0) throw new Error('first write failed');
          lines.push(line);
        },
      },
    });
    expect(() => flaky.warn('kept', { a: 1 })).not.toThrow();
    expect(JSON.parse(lines[0])).toMatchObject({ msg: 'kept', redaction: FIELDS_WITHHELD });

    const broken = createPinoLogger({
      destination: {
        write() {
          throw new Error('EPIPE');
        },
      },
    });
    expect(() => broken.warn('lost', { a: 1 })).toThrow('EPIPE');
  });
});
