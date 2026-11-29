import { trimEndWhile } from '@emdash/shared/util';
import type { UsageAccountView } from '../api/schemas';

const providerName = (id: string) => (id === 'claude' ? 'Claude' : id === 'codex' ? 'Codex' : id);

const SUBSCRIPTION_SUFFIX = 'subscription';
const WHITESPACE = /\s/;

/**
 * Same result as `plan.replace(/\s+subscription$/i, '')`, which is quadratic on a long
 * whitespace run in the plan name the provider returns: drops a final ASCII-case-insensitive
 * "subscription" together with the whitespace before it, if there is any.
 */
function stripSubscriptionSuffix(plan: string): string {
  const head = plan.length - SUBSCRIPTION_SUFFIX.length;
  if (head < 1) return plan;
  for (let index = 0; index < SUBSCRIPTION_SUFFIX.length; index += 1) {
    const expected = SUBSCRIPTION_SUFFIX[index]!;
    const actual = plan[head + index];
    if (actual !== expected && actual !== expected.toUpperCase()) return plan;
  }
  const trimmed = trimEndWhile(plan.slice(0, head), (character) => WHITESPACE.test(character));
  return trimmed.length < head ? trimmed : plan;
}

export function usageAccountTitle(view: UsageAccountView): string {
  const plan = view.account.plan?.trim().replace(/^(?:claude|codex|chatgpt)\s+/i, '');
  const shortPlan =
    plan === undefined ? undefined : stripSubscriptionSuffix(plan).replaceAll('_', ' ');
  const name = providerName(view.providerId);
  const subscription = shortPlan
    ? `${name} ${shortPlan.charAt(0).toUpperCase()}${shortPlan.slice(1)}`
    : name;
  const identity = view.account.organization?.trim() || view.account.email?.trim();
  return identity ? `${subscription} (${identity})` : subscription;
}
