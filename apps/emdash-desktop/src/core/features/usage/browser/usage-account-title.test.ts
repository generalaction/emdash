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

  it('strips the suffix after a long whitespace run in linear time', () => {
    const start = performance.now();
    expect(usageAccountTitle(view(`max${' '.repeat(100_000)}x subscription`))).toBe(
      `Claude Max${' '.repeat(100_000)}x`
    );
    expect(usageAccountTitle(view(`max${' '.repeat(100_000)}x`))).toBe(
      `Claude Max${' '.repeat(100_000)}x`
    );
    expect(performance.now() - start).toBeLessThan(250);
  });
});
