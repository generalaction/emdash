import { secret, type Secret } from '@emdash/shared';
import { openFixture } from '@tooling/utils/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createConversationRegistry,
  conversationRegistryTable as conversationRows,
} from '@core/features/conversations/api/node/registry';
import { MachinesService } from '@core/features/machines/api/node/machines-service';
import {
  createWorkspaceRegistry,
  workspaceRegistryTable as workspaces,
} from '@core/features/workspaces/api/node/registry';
import { tombstoneWorkspaceRow } from '@core/features/workspaces/api/node/registry/workspace-tombstones';
import type { AppDb } from '@core/services/app-db/node/db';
import { projects, sshConnections, tasks } from '@core/services/app-db/node/schema';
import { SshCredentialService } from '@core/services/ssh/node/credentials/ssh-credential-service';

async function insertSshConnection(db: AppDb): Promise<void> {
  await db.insert(sshConnections).values({
    id: 'ssh-1',
    name: 'Existing SSH',
    host: 'example.com',
    port: 22,
    username: 'jona',
    authType: 'agent',
    useAgent: 1,
  });
}

async function insertRemoteWorkspace(db: AppDb): Promise<void> {
  await db.insert(workspaces).values({
    id: 'workspace-root-1',
    type: 'project-ssh',
    kind: 'repository',
    location: 'remote',
    sshConnectionId: 'ssh-1',
    path: '/repo',
  });
}

describe('MachinesService', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let service: MachinesService;
  const deleteAllCredentials = vi.fn();
  const dropConnection = vi.fn();
  const removeRuntimeState = vi.fn();
  const getPassword = vi.fn();
  const getPassphrase = vi.fn();
  const storePassword = vi.fn();
  const storePassphrase = vi.fn();
  const deletePassword = vi.fn();
  const deletePassphrase = vi.fn();

  beforeEach(async () => {
    fixture = await openFixture('empty');
    deleteAllCredentials.mockReset().mockResolvedValue([]);
    dropConnection.mockReset().mockResolvedValue(undefined);
    removeRuntimeState.mockReset();
    getPassword.mockReset().mockResolvedValue(secret('saved-password'));
    getPassphrase.mockReset().mockResolvedValue(secret('saved-passphrase'));
    storePassword.mockReset();
    storePassphrase.mockReset();
    deletePassword.mockReset();
    deletePassphrase.mockReset();
    service = new MachinesService({
      db: fixture.db,
      credentials: {
        getPassword,
        getPassphrase,
        deleteAllCredentials,
      },
      readFile: async () => 'test key',
      prepareCredentials: (id, credentials) => () => {
        if (credentials.password) storePassword(id, credentials.password);
        else deletePassword(id);
        if (credentials.passphrase) storePassphrase(id, credentials.passphrase);
        else deletePassphrase(id);
      },
      ssh: {
        dropConnection,
        removeRuntimeState,
      },
      log: { warn: vi.fn() },
    });
  });

  afterEach(() => {
    fixture.close();
  });

  it('does not write credentials when the connection row write fails', async () => {
    await insertSshConnection(fixture.db);
    fixture.sqlite.exec(`CREATE TRIGGER fail_connection_write BEFORE INSERT ON ssh_connections
      BEGIN SELECT RAISE(ABORT, 'database write failed'); END`);
    await expect(
      service.saveMachine({
        id: 'ssh-1',
        name: 'Existing SSH',
        host: 'new.example.com',
        port: 22,
        username: 'jona',
        authType: 'password',
        password: 'replacement',
      })
    ).rejects.toThrow('database write failed');
    expect(storePassword).not.toHaveBeenCalled();
    expect(deletePassphrase).not.toHaveBeenCalled();
  });

  it('rejects retaining a password after changing the destination without mutating the saved machine', async () => {
    await insertSshConnection(fixture.db);
    await fixture.db
      .update(sshConnections)
      .set({ authType: 'password' })
      .where(eq(sshConnections.id, 'ssh-1'));
    await expect(
      service.saveMachine({
        id: 'ssh-1',
        name: 'Existing SSH',
        host: 'different.example.com',
        port: 22,
        username: 'jona',
        authType: 'password',
        password: '',
      })
    ).rejects.toThrow('Enter a password');
    expect(getPassword).not.toHaveBeenCalled();
    expect(storePassword).not.toHaveBeenCalled();
    expect(deletePassword).not.toHaveBeenCalled();
    expect(dropConnection).not.toHaveBeenCalled();
    const [saved] = await fixture.db
      .select()
      .from(sshConnections)
      .where(eq(sshConnections.id, 'ssh-1'));
    expect(saved.host).toBe('example.com');
  });

  it('clears the old passphrase when switching keys', async () => {
    await insertSshConnection(fixture.db);
    await fixture.db
      .update(sshConnections)
      .set({ authType: 'key', privateKeyPath: '/keys/old' })
      .where(eq(sshConnections.id, 'ssh-1'));
    await service.saveMachine({
      id: 'ssh-1',
      name: 'Existing SSH',
      host: 'example.com',
      port: 22,
      username: 'jona',
      authType: 'key',
      privateKeyPath: '/keys/new',
      passphrase: '',
    });
    expect(getPassphrase).not.toHaveBeenCalled();
    expect(deletePassphrase).toHaveBeenCalledWith('ssh-1');
  });

  it.each(['password', 'key'] as const)(
    'retains compatible %s credentials without returning them',
    async (authType) => {
      await insertSshConnection(fixture.db);
      await fixture.db
        .update(sshConnections)
        .set({ authType, privateKeyPath: '/keys/work' })
        .where(eq(sshConnections.id, 'ssh-1'));
      const saved = await service.saveMachine({
        id: 'ssh-1',
        name: 'Renamed',
        host: 'example.com',
        port: 22,
        username: 'jona',
        authType,
        privateKeyPath: '/keys/work',
        password: '',
        passphrase: '',
      });
      const get = authType === 'password' ? getPassword : getPassphrase;
      const store = authType === 'password' ? storePassword : storePassphrase;
      expect(get).toHaveBeenCalledWith('ssh-1', expect.any(String));
      expect(store.mock.calls[0][1].expose()).toBe(
        authType === 'password' ? 'saved-password' : 'saved-passphrase'
      );
      expect(saved).not.toHaveProperty('password');
      expect(saved).not.toHaveProperty('passphrase');
    }
  );

  it.each(['password', 'key'] as const)(
    'stores replacement %s credentials and clears inactive secrets',
    async (authType) => {
      await insertSshConnection(fixture.db);
      const saved = await service.saveMachine({
        id: 'ssh-1',
        name: 'Existing SSH',
        host: 'new.example.com',
        port: 22,
        username: 'jona',
        authType,
        privateKeyPath: '/keys/new',
        password: 'new password',
        passphrase: 'new passphrase',
      });
      expect(getPassword).not.toHaveBeenCalled();
      expect(getPassphrase).not.toHaveBeenCalled();
      const store = authType === 'password' ? storePassword : storePassphrase;
      expect(store.mock.calls[0][1].expose()).toBe(
        authType === 'password' ? 'new password' : 'new passphrase'
      );
      expect(authType === 'password' ? deletePassphrase : deletePassword).toHaveBeenCalledWith(
        'ssh-1'
      );
      expect(saved).not.toHaveProperty('password');
      expect(saved).not.toHaveProperty('passphrase');
    }
  );

  it('rejects a missing retained password before writing or disconnecting', async () => {
    await insertSshConnection(fixture.db);
    await fixture.db
      .update(sshConnections)
      .set({ authType: 'password' })
      .where(eq(sshConnections.id, 'ssh-1'));
    getPassword.mockResolvedValue(null);
    await expect(
      service.saveMachine({
        id: 'ssh-1',
        name: 'Existing SSH',
        host: 'example.com',
        port: 22,
        username: 'jona',
        authType: 'password',
        password: '',
      })
    ).rejects.toThrow('Enter a password');
    expect(storePassword).not.toHaveBeenCalled();
    expect(dropConnection).not.toHaveBeenCalled();
  });

  it('rejects duplicate machine names with a user-facing error', async () => {
    await insertSshConnection(fixture.db);

    await expect(
      service.saveMachine({
        name: 'Existing SSH',
        host: 'other.example.com',
        port: 22,
        username: 'jona',
        authType: 'agent',
        useAgent: true,
      })
    ).rejects.toThrow(
      'An SSH connection named “Existing SSH” already exists. Choose a different name.'
    );
  });

  it('allows saving an existing machine without renaming it', async () => {
    await insertSshConnection(fixture.db);
    const events: unknown[] = [];
    service.on('machine:mutated', (event) => {
      events.push(event);
    });

    await expect(
      service.saveMachine({
        id: 'ssh-1',
        name: 'Existing SSH',
        host: 'example.org',
        port: 22,
        username: 'jona',
        authType: 'agent',
        useAgent: true,
      })
    ).resolves.toMatchObject({ id: 'ssh-1', name: 'Existing SSH', host: 'example.org' });
    expect(dropConnection).toHaveBeenCalledWith('ssh-1');
    expect(events).toEqual([{ type: 'saved', connectionId: 'ssh-1' }]);
  });

  it('does not drop a pooled connection when creating a new machine', async () => {
    const events: unknown[] = [];
    service.on('machine:mutated', (event) => {
      events.push(event);
    });

    const saved = await service.saveMachine({
      name: 'New SSH',
      host: 'example.org',
      port: 22,
      username: 'jona',
      authType: 'agent',
      useAgent: true,
    });

    expect(dropConnection).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'saved', connectionId: saved.id }]);
  });

  it('deletes an unused machine even when an orphan workspace still references it', async () => {
    await insertSshConnection(fixture.db);
    await insertRemoteWorkspace(fixture.db);
    const events: unknown[] = [];
    service.on('machine:mutated', (event) => {
      events.push(event);
    });

    let credentialDeleteSawConnectionRows: number | undefined;
    deleteAllCredentials.mockImplementation(async (connectionId: string) => {
      const row = fixture.sqlite
        .prepare('SELECT COUNT(*) AS count FROM ssh_connections WHERE id = ?')
        .get(connectionId) as { count: number };
      credentialDeleteSawConnectionRows = row.count;
      return [];
    });

    await service.deleteMachine('ssh-1');

    const remainingConnections = await fixture.db
      .select()
      .from(sshConnections)
      .where(eq(sshConnections.id, 'ssh-1'));
    const remainingWorkspaces = await fixture.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, 'workspace-root-1'));

    expect(remainingConnections).toHaveLength(0);
    // Forget-host purges the host's mirror rows (ADR 0006), not just untracks them.
    expect(remainingWorkspaces).toHaveLength(0);
    expect(credentialDeleteSawConnectionRows).toBe(0);
    expect(dropConnection).toHaveBeenCalledWith('ssh-1');
    expect(deleteAllCredentials).toHaveBeenCalledWith('ssh-1');
    expect(removeRuntimeState).toHaveBeenCalledWith('ssh-1');
    expect(events).toEqual([{ type: 'deleted', connectionId: 'ssh-1' }]);
  });

  it('purges the host workspace mirror rows, pending deletion tombstones included', async () => {
    await insertSshConnection(fixture.db);
    const registry = createWorkspaceRegistry(fixture.db);
    const tombstoned = registry.recordCreationIntent({
      id: 'workspace-tombstoned',
      type: 'project-ssh',
      kind: 'worktree',
      location: 'remote',
      sshConnectionId: 'ssh-1',
      path: '/repo/.worktrees/pending',
    });
    tombstoneWorkspaceRow(fixture.db, {
      workspace: tombstoned,
      options: { deleteBranch: true, deleteConversations: false },
      createdAt: 1,
    });
    registry.recordCreationIntent({
      id: 'workspace-untracked',
      type: 'project-ssh',
      kind: 'worktree',
      location: 'remote',
      sshConnectionId: 'ssh-1',
      path: '/repo/.worktrees/gone',
    });
    registry.untrack(['workspace-untracked'], '2026-01-01T00:00:00.000Z');
    // A local row is another host's mirror — forget must not touch it.
    registry.recordCreationIntent({
      id: 'workspace-local',
      type: 'local',
      kind: 'worktree',
      location: 'local',
      path: '/local/.worktrees/keep',
    });

    await service.deleteMachine('ssh-1');

    const remaining = await fixture.db.select({ id: workspaces.id }).from(workspaces);
    expect(remaining.map((row) => row.id)).toEqual(['workspace-local']);
  });

  it('applies the conversation mirror rules when forgetting a host', async () => {
    await insertSshConnection(fixture.db);
    // A task-linked cached record and an unlinked mirror row, both from this host. The
    // task's project must not reference the machine or deletion is refused.
    await fixture.db.insert(projects).values({ id: 'project-1', name: 'Unrelated Project' });
    await fixture.db
      .insert(tasks)
      .values({ id: 'task-1', projectId: 'project-1', name: 'Task', status: 'running' });
    const registry = createConversationRegistry(fixture.db);
    registry.register({
      id: 'conv-linked',
      projectId: 'project-1',
      taskId: 'task-1',
      title: 'Linked',
      provider: 'claude',
      type: 'acp',
      location: 'remote',
      sshConnectionId: 'ssh-1',
      isInitialConversation: true,
    });
    registry.adopt({
      id: 'conv-unlinked',
      title: 'Unlinked mirror',
      provider: 'codex',
      type: 'pty',
      location: 'remote',
      sshConnectionId: 'ssh-1',
      lastObservedAt: '2026-01-01T00:00:00.000Z',
      observedStatus: 'present',
    });

    await service.deleteMachine('ssh-1');

    // Spec §7.3: linked records stay visible as stale observations; unlinked mirror rows
    // drop with the mirror. The host's own index is untouched — re-adding reconverges.
    const rows = await fixture.db.select().from(conversationRows);
    expect(rows.map((row) => row.id)).toEqual(['conv-linked']);
    expect(rows[0]).toMatchObject({ taskId: 'task-1', untrackedAt: null });
  });

  it('setSyncLocalSettings persists the toggle without dropping the connection', async () => {
    await insertSshConnection(fixture.db);
    const mutatedEvents: unknown[] = [];
    const syncEvents: unknown[] = [];
    service.on('machine:mutated', (event) => {
      mutatedEvents.push(event);
    });
    service.on('machine:sync-local-settings-changed', (event) => {
      syncEvents.push(event);
    });

    const updated = await service.setSyncLocalSettings('ssh-1', true);
    expect(updated).toMatchObject({ id: 'ssh-1', syncLocalSettings: true });

    const [row] = await fixture.db
      .select()
      .from(sshConnections)
      .where(eq(sshConnections.id, 'ssh-1'));
    expect(row?.metadata?.syncLocalSettings).toBe(true);

    const machines = await service.getMachines();
    expect(machines.find((machine) => machine.id === 'ssh-1')?.syncLocalSettings).toBe(true);

    // Flipping the toggle must not invalidate the pinned host connection.
    expect(dropConnection).not.toHaveBeenCalled();
    expect(mutatedEvents).toEqual([]);
    expect(syncEvents).toEqual([{ connectionId: 'ssh-1', enabled: true }]);

    await service.setSyncLocalSettings('ssh-1', false);
    const after = await service.getMachines();
    expect(after.find((machine) => machine.id === 'ssh-1')?.syncLocalSettings).toBe(false);
  });

  it('setSyncLocalSettings rejects unknown machines', async () => {
    await expect(service.setSyncLocalSettings('missing', true)).rejects.toThrow(
      'SSH connection missing not found'
    );
  });

  it('saveMachine preserves the sync toggle stored in metadata', async () => {
    await insertSshConnection(fixture.db);
    await service.setSyncLocalSettings('ssh-1', true);

    const saved = await service.saveMachine({
      id: 'ssh-1',
      name: 'Existing SSH',
      host: 'example.org',
      port: 22,
      username: 'jona',
      authType: 'agent',
      useAgent: true,
    });
    expect(saved.syncLocalSettings).toBe(true);

    const machines = await service.getMachines();
    expect(machines.find((machine) => machine.id === 'ssh-1')?.syncLocalSettings).toBe(true);
  });

  it('does not delete credentials when a project still uses the machine', async () => {
    await insertSshConnection(fixture.db);
    await insertRemoteWorkspace(fixture.db);
    await fixture.db.insert(projects).values({
      id: 'project-1',
      name: 'Blocking Project',
      repositoryWorkspaceId: 'workspace-root-1',
    });

    await expect(service.deleteMachine('ssh-1')).rejects.toThrow(
      'SSH connection is used by Blocking Project'
    );

    const remainingConnections = await fixture.db
      .select()
      .from(sshConnections)
      .where(eq(sshConnections.id, 'ssh-1'));
    expect(remainingConnections).toHaveLength(1);
    expect(dropConnection).not.toHaveBeenCalled();
    expect(deleteAllCredentials).not.toHaveBeenCalled();
    expect(removeRuntimeState).not.toHaveBeenCalled();
  });

  it('removes runtime state when credential cleanup fails after database deletion', async () => {
    await insertSshConnection(fixture.db);
    deleteAllCredentials.mockRejectedValueOnce(new Error('Keychain unavailable'));

    await expect(service.deleteMachine('ssh-1')).rejects.toThrow('Keychain unavailable');

    const remainingConnections = await fixture.db
      .select()
      .from(sshConnections)
      .where(eq(sshConnections.id, 'ssh-1'));
    expect(remainingConnections).toHaveLength(0);
    expect(removeRuntimeState).toHaveBeenCalledWith('ssh-1');
  });

  describe('with the real credential service', () => {
    const stored = new Map<string, Secret<string>>();
    let undeletable: string[];
    let events: unknown[];

    beforeEach(async () => {
      stored.clear();
      undeletable = [];
      events = [];
      const credentials = new SshCredentialService({
        getSecret: async (key) => stored.get(key) ?? null,
        setSecret: async (key, value) => void stored.set(key, value),
        deleteSecret: async (key) => {
          if (undeletable.includes(key)) throw new Error('Keychain unavailable');
          stored.delete(key);
        },
      });
      await credentials.storePassword('ssh-1', secret('hunter2'));
      await credentials.storePassphrase('ssh-1', secret('correct horse'));
      await insertSshConnection(fixture.db);
      service = new MachinesService({
        db: fixture.db,
        credentials,
        prepareCredentials: () => () => {},
        ssh: { dropConnection, removeRuntimeState },
        log: { warn: vi.fn() },
      });
      service.on('machine:mutated', (event) => {
        events.push(event);
      });
    });

    it.each([
      { failed: ['password'], named: 'saved password could not be removed' },
      { failed: ['passphrase'], named: 'saved passphrase could not be removed' },
      {
        failed: ['password', 'passphrase'],
        named: 'saved password and passphrase could not be removed',
      },
    ])('reports $failed left behind after deleting the machine', async ({ failed, named }) => {
      undeletable = failed.map((type) => `ssh:ssh-1:${type}`);

      const error = await service.deleteMachine('ssh-1').then(
        () => undefined,
        (reason: unknown) => reason
      );

      expect(String(error)).toContain(named);
      expect(String(error)).not.toMatch(/hunter2|correct horse/);
      expect([...stored.keys()]).toEqual(undeletable);
      await expect(service.getMachines()).resolves.toEqual([]);
      expect(removeRuntimeState).toHaveBeenCalledWith('ssh-1');
      expect(events).toEqual([{ type: 'deleted', connectionId: 'ssh-1' }]);
    });

    it('deletes the machine and its credentials without an error', async () => {
      await expect(service.deleteMachine('ssh-1')).resolves.toBeUndefined();

      expect(stored.size).toBe(0);
      await expect(service.getMachines()).resolves.toEqual([]);
      expect(removeRuntimeState).toHaveBeenCalledWith('ssh-1');
      expect(events).toEqual([{ type: 'deleted', connectionId: 'ssh-1' }]);
    });
  });
});
