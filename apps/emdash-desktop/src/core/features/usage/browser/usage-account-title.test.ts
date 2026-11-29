import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { describe, expect, it } from 'vitest';
import type { UsageAccountView } from '../api/schemas';
import { usageAccountTitle } from './usage-account-title';

const view = (plan: string | undefined, providerId = 'claude') =>
  ({ providerId, account: { plan }, windows: [] }) as unknown as UsageAccountView;

describe('usageAccountTitle', () => {
  it.each([
    [undefined, 'Claude'],
    ['', 'Claude'],
    ['Pro', 'Claude Pro'],
    ['claude max subscription', 'Claude Max'],
    ['ChatGPT Plus Subscription', 'Claude Plus'],
    ['team_plan  SUBSCRIPTION', 'Claude Team plan'],
    ['subscription', 'Claude Subscription'],
    [' subscription', 'Claude Subscription'],
    ['Prosubscription', 'Claude Prosubscription'],
    ['max\tsubscription', 'Claude Max'],
    ['max subscriptions', 'Claude Max subscriptions'],
    // Only ASCII letters match case-insensitively, as in a regex without the u flag.
    ['Max SUBSCRİPTION', 'Claude Max SUBSCRİPTION'],
  ])('titles plan %j as %j', (plan, title) => {
    expect(usageAccountTitle(view(plan))).toBe(title);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it.each([
    ['with the suffix', (size: number) => `max${' '.repeat(size)}x subscription`],
    ['without the suffix', (size: number) => `max${' '.repeat(size)}x`],
  ])(
    'titles a plan with a long whitespace run %s in linear time',
    (_name, plan) => {
      expect(usageAccountTitle(view(plan(1_000)))).toBe(`Claude Max${' '.repeat(1_000)}x`);
      const growth = measureGrowth((size) => usageAccountTitle(view(plan(size))), { size: 1_000 });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});
