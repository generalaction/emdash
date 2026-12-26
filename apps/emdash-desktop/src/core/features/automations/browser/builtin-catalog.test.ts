import { describe, expect, it } from 'vitest';
import { emptyStateAutomationTemplates } from './builtin-catalog';

describe('emptyStateAutomationTemplates', () => {
  it('daily template runs every day', () => {
    const daily = emptyStateAutomationTemplates.find(({ id }) => id === 'daily-change-summary');

    expect(daily?.defaultTrigger.expr.split(' ').at(-1)).toBe('*');
  });
});
