import { describe, expect, it } from 'vitest';
import { secret } from '../secret';
import { REDACTED } from '../secret';
import { normalizePaths, prepareFields, serializeError } from './prepare';

describe('prepareFields', () => {
  it('replaces Secret<T> with [REDACTED]', () => {
    const result = prepareFields({ token: secret('tok_abc', 'token') });
    expect(result).toEqual({ token: REDACTED });
  });

  it('replaces nested Secret<T> with [REDACTED]', () => {
    const result = prepareFields({ user: { password: secret('hunter2') } });
    expect((result as Record<string, Record<string, unknown>>).user.password).toBe(REDACTED);
  });

  it('serializes Error instances', () => {
    const e = new Error('boom');
    const result = prepareFields({ err: e }) as Record<string, Record<string, unknown>>;
    expect(result.err.name).toBe('Error');
    expect(result.err.message).toBe('boom');
  });

  it('handles circular references', () => {
    const obj: Record<string, unknown> = { a: 1 };
    obj.self = obj;
    const result = prepareFields(obj) as Record<string, unknown>;
    expect(result.self).toBe('[Circular]');
  });

  it('handles an error that is its own cause or sits in a cause cycle', () => {
    const self = new Error('self');
    self.cause = self;
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    a.cause = { wrapped: b };

    expect((prepareFields({ error: self }) as { error: { cause: unknown } }).error.cause).toBe(
      '[Circular]'
    );
    const chain = prepareFields(a) as { cause: { wrapped: { cause: unknown } } };
    expect(chain.cause.wrapped.cause).toBe('[Circular]');
  });

  it('passes primitives through unchanged', () => {
    expect(prepareFields('hello')).toBe('hello');
    expect(prepareFields(42)).toBe(42);
    expect(prepareFields(true)).toBe(true);
    expect(prepareFields(null)).toBeNull();
  });

  it('recurses into arrays', () => {
    const result = prepareFields([secret('x'), 'plain']) as unknown[];
    expect(result[0]).toBe(REDACTED);
    expect(result[1]).toBe('plain');
  });

  it('handles circular arrays without overflowing the call stack', () => {
    const arr: unknown[] = ['a'];
    arr.push(arr);
    expect(prepareFields(arr)).toEqual(['a', '[Circular]']);
  });

  it('preserves shared non-circular references across sibling branches', () => {
    const shared = { id: 'ws-1' };
    const list = [1, 2];
    expect(prepareFields({ first: shared, second: shared, a: list, b: list })).toEqual({
      first: { id: 'ws-1' },
      second: { id: 'ws-1' },
      a: [1, 2],
      b: [1, 2],
    });
  });

  it('bounds expansion of deeply shared diamond graphs', () => {
    let node: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i++) {
      node = { left: node, right: node };
    }
    const serialized = JSON.stringify(prepareFields(node));
    expect(serialized).toContain('[Truncated]');
  });
});

describe('serializeError', () => {
  it('includes name, message, and stack', () => {
    const e = new Error('test error');
    const result = serializeError(e);
    expect(result.name).toBe('Error');
    expect(result.message).toBe('test error');
    expect(result.stack).toBeDefined();
  });

  it('normalizes home directory paths in stack', () => {
    const e = new Error('test');
    e.stack = `/Users/alice/code/app.ts:10`;
    const result = serializeError(e);
    expect(result.stack).toContain('/Users/~/');
    expect(result.stack).not.toContain('/Users/alice/');
  });
});

describe('normalizePaths', () => {
  it('rewrites /Users/ paths', () => {
    expect(normalizePaths('/Users/alice/code')).toBe('/Users/~/code');
  });

  it('rewrites /home/ paths', () => {
    expect(normalizePaths('/home/bob/work')).toBe('/home/~/work');
  });

  it('rewrites Windows Users paths', () => {
    expect(normalizePaths('C:\\Users\\carol\\Documents')).toBe('C:\\Users\\~\\Documents');
  });

  it('leaves other paths unchanged', () => {
    expect(normalizePaths('/var/log/app.log')).toBe('/var/log/app.log');
  });
});
