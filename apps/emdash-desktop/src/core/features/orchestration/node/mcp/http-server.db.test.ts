import { formatHostRef, hostRef, LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import type { HostDependencySnapshot } from '@emdash/core/services/host-dependencies/node';
import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationRegistry } from '@core/features/conversations/api/node/registry';
import { DEFAULT_EMDASH_MCP_SETTINGS, type EmdashMcpSettings } from '../../api/settings';
import { EmdashMcpServer } from './http-server';

describe('EmdashMcpServer', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  let server: EmdashMcpServer;
  let settings: EmdashMcpSettings;
  let dependencySnapshot: HostDependencySnapshot | undefined;

  beforeEach(async () => {
    fixture = await openFixture('empty');
    settings = { ...DEFAULT_EMDASH_MCP_SETTINGS };
    dependencySnapshot = {
      dependencies: {
        claude: {
          status: 'available',
          candidates: [],
          installOptions: [],
          definition: { id: 'claude', category: 'agent' },
        },
        codex: {
          status: 'missing',
          candidates: [],
          installOptions: [],
          definition: { id: 'codex', category: 'agent' },
        },
      },
    } as unknown as HostDependencySnapshot;

    server = new EmdashMcpServer({
      db: fixture.db,
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      } as never,
      appVersion: '1.2.19-test',
      getSettings: async () => settings,
      getHostAvailability: (host) =>
        host.type === 'local'
          ? { kind: 'ready', generation: 1 }
          : { kind: 'unavailable', recovery: 'eligible' },
      getDependencySnapshot: async () => dependencySnapshot,
    });
  });

  afterEach(async () => {
    await server.dispose();
    fixture.close();
  });

  function seedLiveConversation(suffix = '1') {
    const projectId = `proj-${suffix}`;
    const workspaceId = `ws-${suffix}`;
    const taskId = `task-${suffix}`;
    const conversationId = `conv-${suffix}`;

    fixture.sqlite
      .prepare(`INSERT INTO projects (id, name) VALUES (?, ?)`)
      .run(projectId, `Project ${suffix}`);
    fixture.sqlite
      .prepare(
        `INSERT INTO workspaces (id, type, kind, location, path, observed_git) VALUES (?, 'local', 'worktree', 'local', ?, ?)`
      )
      .run(
        workspaceId,
        `/tmp/worktrees/task-${suffix}`,
        JSON.stringify({ v: 1, branch: `feat/task-${suffix}` })
      );
    fixture.sqlite
      .prepare(
        `INSERT INTO tasks (id, project_id, name, status, workspace_id, task_branch) VALUES (?, ?, ?, 'running', ?, ?)`
      )
      .run(taskId, projectId, `Task ${suffix}`, workspaceId, `feat/task-${suffix}`);
    createConversationRegistry(fixture.db).register({
      id: conversationId,
      projectId,
      taskId,
      title: `Conversation ${suffix}`,
      provider: 'claude',
      type: 'acp',
      location: 'local',
      sshConnectionId: null,
    });

    return { projectId, workspaceId, taskId, conversationId };
  }

  it('rejects requests carrying an Origin header before authentication', async () => {
    const endpoint = await server.ensureStarted();
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(response.status).toBe(403);
  });

  it('rejects unsupported HTTP methods, unknown paths, and missing/invalid bearer tokens', async () => {
    const endpoint = await server.ensureStarted();

    const wrongPath = await fetch(endpoint.replace('/mcp', '/other'), { method: 'POST' });
    expect(wrongPath.status).toBe(404);

    const getRes = await fetch(endpoint, { method: 'GET' });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST, DELETE');

    const missingAuth = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(missingAuth.status).toBe(401);

    const badAuth = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer not-a-real-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(badAuth.status).toBe(401);
  });

  it('serves initialize, tools/list, emdash_capabilities, and DELETE over loopback HTTP', async () => {
    const seeded = seedLiveConversation();
    const reg = await server.resolveSessionMcpServer({
      hostRef: LOCAL_HOST_REF,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      conversationId: seeded.conversationId,
      providerId: 'claude',
      workspaceId: seeded.workspaceId,
      workspacePath: '/tmp/worktrees/task-1',
    });

    expect(reg).not.toBeNull();
    expect(reg?.name).toBe('emdash');
    expect(reg?.transport).toBe('http');
    expect(reg?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const authHeader = reg?.headers?.Authorization;
    expect(authHeader).toMatch(/^Bearer /);

    const initRes = await fetch(reg!.url!, {
      method: 'POST',
      headers: {
        Authorization: authHeader!,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-agent', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { serverInfo: { name: string; version: string } };
    };
    expect(initJson.result.serverInfo).toEqual({ name: 'emdash', version: '1.2.19-test' });

    const listRes = await fetch(reg!.url!, {
      method: 'POST',
      headers: {
        Authorization: authHeader!,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listJson.result.tools.map((tool) => tool.name)).toEqual(['emdash_capabilities']);

    const callRes = await fetch(reg!.url!, {
      method: 'POST',
      headers: {
        Authorization: authHeader!,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'emdash_capabilities',
          arguments: {},
        },
      }),
    });
    expect(callRes.status).toBe(200);
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    const payload = JSON.parse(callJson.result.content[0]!.text) as {
      caller: Record<string, unknown>;
      settings: EmdashMcpSettings;
      hosts: Array<{ hostRef: string; availability: string }>;
      providers: Array<{ id: string; installed: boolean }>;
    };
    expect(payload.caller).toMatchObject({
      projectId: seeded.projectId,
      projectName: 'Project 1',
      taskId: seeded.taskId,
      taskName: 'Task 1',
      conversationId: seeded.conversationId,
      providerId: 'claude',
      hostRef: formatHostRef(LOCAL_HOST_REF),
      workspacePath: '/tmp/worktrees/task-1',
      branch: 'feat/task-1',
      depth: 0,
      maxDepth: 1,
    });
    expect(payload.settings).toEqual(DEFAULT_EMDASH_MCP_SETTINGS);
    expect(payload.hosts[0]).toMatchObject({
      hostRef: formatHostRef(LOCAL_HOST_REF),
      availability: 'ready',
    });
    expect(payload.providers.map((provider) => provider.id)).toEqual(['claude']);

    const deleteRes = await fetch(reg!.url!, {
      method: 'DELETE',
      headers: {
        Authorization: authHeader!,
      },
    });
    expect(deleteRes.status).toBe(200);
  });

  it('enforces host pinning on handleMcpRequest, settings disablement, and archived task revocation', async () => {
    const seeded = seedLiveConversation('2');
    const reg = await server.resolveSessionMcpServer({
      hostRef: LOCAL_HOST_REF,
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      conversationId: seeded.conversationId,
      providerId: 'claude',
      workspaceId: seeded.workspaceId,
      workspacePath: '/tmp/worktrees/task-2',
    });
    const authHeader = reg!.headers!.Authorization!;

    // Presenting a local token via a remote sourceHostRef fails closed with 401.
    const wrongHostResponse = await server.handleMcpRequest(
      new Request(reg!.url!, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
      { sourceHostRef: hostRef('remote', 'ssh-1') }
    );
    expect(wrongHostResponse.status).toBe(401);

    // Disabling the built-in MCP server returns 503 and prevents new session injection.
    settings = { ...settings, enabled: false };
    const disabledRes = await fetch(reg!.url!, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(disabledRes.status).toBe(503);
    expect(
      await server.resolveSessionMcpServer({
        hostRef: LOCAL_HOST_REF,
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        conversationId: seeded.conversationId,
        providerId: 'claude',
      })
    ).toBeNull();

    // Re-enabling works until the task is archived, after which auth fails closed with 401.
    settings = { ...settings, enabled: true };
    fixture.sqlite
      .prepare(`UPDATE tasks SET archived_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(seeded.taskId);

    const archivedRes = await fetch(reg!.url!, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(archivedRes.status).toBe(401);
  });
});
