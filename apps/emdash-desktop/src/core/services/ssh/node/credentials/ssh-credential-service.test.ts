import { inspect } from 'node:util';
import { REDACTED, secret, type Secret } from '@emdash/shared';
import { log } from '@emdash/shared/logger';
import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import type { SecretStore } from '@core/primitives/secrets/api/secret-store';
import { SshCredentialService } from './ssh-credential-service';

vi.mock('@emdash/shared/logger', () => ({ log: { warn: vi.fn() } }));

class InMemorySecretStore implements SecretStore {
  readonly secrets = new Map<string, Secret<string>>();

  async getSecret(key: string): Promise<Secret<string> | null> {
    return this.secrets.get(key) ?? null;
  }

  async setSecret(key: string, value: Secret<string>): Promise<void> {
    this.secrets.set(key, value);
  }

  async deleteSecret(key: string): Promise<void> {
    this.secrets.delete(key);
  }
}

function makeService() {
  const store = new InMemorySecretStore();
  return { store, service: new SshCredentialService(store) };
}

describe('SshCredentialService', () => {
  it('does not reuse a passphrase for a different effective key identity', async () => {
    const { service } = makeService();
    await service.storePassphrase('conn-1', secret('old passphrase'), 'old-key-identity');
    expect((await service.getPassphrase('conn-1', 'old-key-identity'))?.expose()).toBe(
      'old passphrase'
    );
    await expect(service.getPassphrase('conn-1', 'new-key-identity')).resolves.toBeNull();
  });

  it('does not reuse a bound password for another destination or fall back to a legacy secret', async () => {
    const { service, store } = makeService();
    await service.storePassword('conn-1', secret('new password'), 'destination-a');
    await store.setSecret('ssh:conn-1:password', secret('stale legacy password'));
    await expect(service.getPassword('conn-1', 'destination-b')).resolves.toBeNull();
    expect((await service.getPassword('conn-1', 'destination-a'))?.expose()).toBe('new password');
  });

  it('does not infer a binding for legacy passphrases', async () => {
    const { service } = makeService();
    await service.storePassphrase('conn-1', secret('legacy passphrase'));
    await expect(service.getPassphrase('conn-1', 'effective-key')).rejects.toThrow(
      'Re-enter your SSH key passphrase'
    );
    expect((await service.getPassphrase('conn-1'))?.expose()).toBe('legacy passphrase');
  });

  it('keeps bound credentials redacted and deletes them with the connection', async () => {
    const { service, store } = makeService();
    await service.storePassword('conn-1', secret('password'), 'destination');
    await service.storePassphrase('conn-1', secret('passphrase'), 'key');
    expect(inspect([...store.secrets.values()])).not.toContain('passphrase');
    expect(JSON.stringify(await service.getPassword('conn-1', 'destination'))).toContain(REDACTED);
    await expect(service.hasPassword('conn-1')).resolves.toBe(true);
    await expect(service.hasPassphrase('conn-1')).resolves.toBe(true);
    await service.deleteAllCredentials('conn-1');
    expect(store.secrets.size).toBe(0);
  });

  it('reports malformed bound records without exposing their contents', async () => {
    const { service, store } = makeService();
    await store.setSecret('ssh:conn-1:password:v1', secret('{secret-value'));
    await expect(service.getPassword('conn-1', 'destination')).rejects.toThrow(
      'Invalid stored SSH credential'
    );
    await expect(service.getPassword('conn-1', 'destination')).rejects.not.toThrow('secret-value');
  });

  it('round-trips a password intact', async () => {
    const { service } = makeService();
    await service.storePassword('conn-1', secret('hunter2', 'ssh-password'));

    const retrieved = await service.getPassword('conn-1');
    expect(retrieved?.expose()).toBe('hunter2');
    await expect(service.hasPassword('conn-1')).resolves.toBe(true);
  });

  it('round-trips a passphrase intact', async () => {
    const { service } = makeService();
    await service.storePassphrase('conn-1', secret('correct horse', 'ssh-passphrase'));

    const retrieved = await service.getPassphrase('conn-1');
    expect(retrieved?.expose()).toBe('correct horse');
  });

  it('stores both credentials through storeCredentials', async () => {
    const { service } = makeService();
    await service.storeCredentials('conn-1', {
      password: secret('pw'),
      passphrase: secret('pp'),
    });

    expect((await service.getPassword('conn-1'))?.expose()).toBe('pw');
    expect((await service.getPassphrase('conn-1'))?.expose()).toBe('pp');
  });

  it('returns null and false for missing credentials', async () => {
    const { service } = makeService();
    await expect(service.getPassword('unknown')).resolves.toBeNull();
    await expect(service.hasPassword('unknown')).resolves.toBe(false);
  });

  it('deleteAllCredentials removes both credentials', async () => {
    const { service } = makeService();
    await service.storeCredentials('conn-1', {
      password: secret('pw'),
      passphrase: secret('pp'),
    });
    await service.deleteAllCredentials('conn-1');

    await expect(service.getPassword('conn-1')).resolves.toBeNull();
    await expect(service.getPassphrase('conn-1')).resolves.toBeNull();
  });

  it('reports a failed password delete while continuing with passphrase deletion', async () => {
    const deleteSecret = vi.fn(async (key: string) => {
      if (key.endsWith(':password')) throw new Error('keychain unavailable');
    });
    const service = new SshCredentialService({
      getSecret: async () => null,
      setSecret: async () => {},
      deleteSecret,
    });

    const failures = await service.deleteAllCredentials('conn-1');

    expect(failures).toEqual(['password']);
    expect(deleteSecret).toHaveBeenCalledWith('ssh:conn-1:passphrase');
    expect(log.warn).toHaveBeenCalledWith(
      'SshCredentialService: failed to delete credential',
      expect.objectContaining({ connectionId: 'conn-1', credential: 'password' })
    );
  });

  it('never leaks plaintext when a credential-carrying object is serialized or logged', async () => {
    const { service } = makeService();
    await service.storePassword('conn-1', secret('hunter2', 'ssh-password'));
    const password = await service.getPassword('conn-1');

    const carrying = { connectionId: 'conn-1', password };
    expect(JSON.stringify(carrying)).not.toContain('hunter2');
    expect(JSON.stringify(carrying)).toContain(REDACTED);
    expect(`${password}`).toBe(REDACTED);
    expect(inspect(carrying)).not.toContain('hunter2');
  });

  it('wraps store failures with the connection id', async () => {
    const failing: SecretStore = {
      getSecret: async () => {
        throw new Error('store offline');
      },
      setSecret: async () => {
        throw new Error('store offline');
      },
      deleteSecret: async () => {
        throw new Error('store offline');
      },
    };
    const service = new SshCredentialService(failing);

    await expect(service.storePassword('conn-9', secret('pw'))).rejects.toThrow(
      'Failed to store password for connection conn-9: store offline'
    );
    await expect(service.getPassphrase('conn-9')).rejects.toThrow(
      'Failed to retrieve passphrase for connection conn-9: store offline'
    );
  });
});
