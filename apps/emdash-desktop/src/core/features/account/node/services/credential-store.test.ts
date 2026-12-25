import { describe, expect, it, vi } from 'vitest';
import { AccountCredentialStore } from './credential-store';

function storeRejectingWith(error: unknown) {
  const fail = async () => {
    throw error;
  };
  return new AccountCredentialStore(
    { getSecret: fail, setSecret: fail, deleteSecret: fail },
    { error: vi.fn() }
  );
}

const operations = [
  ['get', (store: AccountCredentialStore) => store.get(), 'Failed to retrieve session token'],
  ['set', (store: AccountCredentialStore) => store.set('token'), 'Failed to store session token'],
  ['clear', (store: AccountCredentialStore) => store.clear(), 'Failed to clear session token'],
] as const;

describe('AccountCredentialStore', () => {
  it.each(operations)('%s reports a failing secret store', async (_name, run, fallback) => {
    expect(await run(storeRejectingWith('locked'))).toMatchObject({
      success: false,
      error: { type: 'session_persistence_failed', message: fallback, cause: expect.anything() },
    });
    expect(await run(storeRejectingWith(new Error('keychain locked')))).toMatchObject({
      success: false,
      error: { type: 'session_persistence_failed', message: 'keychain locked' },
    });
  });
});
