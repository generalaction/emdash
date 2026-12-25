import { describe, expect, it } from 'vitest';
import { builtinAutomationCatalog } from './builtin-catalog';

describe('builtinAutomationCatalog', () => {
  it('daily template runs every day', () => {
    const daily = builtinAutomationCatalog.find(({ id }) => id === 'daily-change-summary');

    expect(daily?.defaultTrigger.expr.split(' ').at(-1)).toBe('*');
  });
});
