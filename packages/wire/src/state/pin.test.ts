import { createScope } from '@emdash/shared/concurrency';
import { describe, expect, it } from 'vitest';
import { cell } from './core';
import { pin } from './pin';

describe('state pin', () => {
  it('holds demand on every pinned node until its scope is disposed', async () => {
    const scope = createScope();
    const observed: string[] = [];
    const first = cell('a', { onObservedChange: (value) => observed.push(`first:${value}`) });
    const second = cell('b', { onObservedChange: (value) => observed.push(`second:${value}`) });

    pin(scope, [first, second]);
    expect(observed).toEqual(['first:true', 'second:true']);

    await scope.dispose();
    expect(observed.slice(2).sort()).toEqual(['first:false', 'second:false']);
  });
});
