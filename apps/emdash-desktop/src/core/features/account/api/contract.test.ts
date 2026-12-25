import { describe, expect, it } from 'vitest';
import { accountContract } from './contract';

describe('accountContract', () => {
  it('lets the browser sign-in outlast the default call deadline', () => {
    const tenMinutes = 600_000;
    expect(accountContract.signIn.callTimeoutMs).toBeGreaterThanOrEqual(tenMinutes);
    expect(accountContract.linkProviderAccount.callTimeoutMs).toBeGreaterThanOrEqual(tenMinutes);
  });
});
