/**
 * Property: for every task creation input, the prepared creation (what `createTask`
 * commits to the desktop DB and sends to the host) equals a reference derived from the
 * input alone:
 *  - a new worktree's registry spec branches from exactly the selected source branch —
 *    `<remote>/<branch>` only when the selected branch is a remote branch, the bare local
 *    branch otherwise (whether or not the project has remotes); `use-branch` bases on
 *    itself; publication targets the project push remote only when requested;
 *  - the new workspace row and the initial conversation record carry the project's host
 *    (local, or remote + its SSH connection id) and the legacy row type for that host;
 *  - the initial conversation's stored config and its host-index input carry the
 *    requested `autoApprove` exactly (absent when not given), for PTY and ACP alike;
 *  - a repository-instance target reuses the selected workspace and creates none.
 *
 * Driven against the real `prepareCreateTask` and a real SQLite fixture (projects,
 * repository workspaces, an SSH connection); the attached project, its remotes, the
 * project config and the worktree root are fakes.
 *
 * Guards:
 *  - 139447369b a task created from a local branch with no remote was based on
 *    `<remote>/<branch>` because the project had that remote;
 *  - 10829e6986, createTask half: a task created from a local branch, even in a repo
 *    without a remote, was based on `origin/<branch>` (the source branch's remote-ness
 *    was ignored); its git-service base-ref argument-order half (today in the git
 *    runtime's repository-provisioner.ts) is not tested here.
 * The autoApprove clause guards no past fix: e9f09fbc43 added a settings default that is
 * no longer resolved in the main process.
 */
import { hostRef, type HostRef } from '@emdash/core/primitives/host/api';
import { openFixture } from '@tooling/utils/db';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceRegistryTable as workspaces } from '@core/features/workspaces/api/node/registry';
import type { CreateTaskParams } from '@core/primitives/tasks/api';
import { prepareCreateTask } from './createTask';

type Fixture = Awaited<ReturnType<typeof openFixture>>;

const PROJECTS = {
  local: { projectId: 'project-local', repoWs: 'repo-local', host: hostRef('local', 'local') },
  ssh: { projectId: 'project-ssh', repoWs: 'repo-ssh', host: hostRef('remote', 'ssh-1') },
} as const;
type HostKind = keyof typeof PROJECTS;

const branchName = fc.constantFrom('main', 'develop', 'feature/x', 'release/2.0', 'trunk');
const remoteName = fc.constantFrom('origin', 'upstream', 'fork');

const fromBranch = fc.oneof(
  branchName.map((branch) => ({ type: 'local' as const, branch })),
  fc.tuple(branchName, remoteName).map(([branch, name]) => ({
    type: 'remote' as const,
    branch,
    remote: { name, url: `git@example.com:${name}/repo.git` },
  }))
);

const git = fc.oneof(
  fc.record(
    {
      kind: fc.constant('create-branch' as const),
      branchName: fc.constantFrom('task/a', 'feature/new', 'b'),
      fromBranch,
      pushBranch: fc.boolean(),
    },
    { requiredKeys: ['kind', 'branchName', 'fromBranch'] }
  ),
  fc.record({ kind: fc.constant('use-branch' as const), branchName })
);

const initialConversation = fc.option(
  fc.record(
    {
      type: fc.constantFrom('pty' as const, 'acp' as const),
      autoApprove: fc.boolean(),
      initialPrompt: fc.constantFrom('fix it', '  ', ''),
      model: fc.constantFrom('sonnet', ''),
    },
    { requiredKeys: ['type'] }
  ),
  { nil: undefined }
);

const scenario = fc.record({
  host: fc.constantFrom<HostKind>('local', 'ssh'),
  git,
  target: fc.constantFrom('new-worktree' as const, 'repository-instance' as const),
  initialConversation,
  baseRemote: fc.option(remoteName, { nil: null }),
  pushRemote: remoteName,
});
type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function attachedProject(host: HostKind, s: Scenario) {
  const { projectId, repoWs, host: ref } = PROJECTS[host];
  return {
    project: {
      id: projectId,
      name: projectId,
      path: `/repos/${projectId}`,
      repositoryWorkspaceId: repoWs,
    },
    repoPath: `/repos/${projectId}`,
    host: ref,
    gitRepository: {
      getEffectiveRemotes: async () => ({ baseRemote: s.baseRemote, pushRemote: s.pushRemote }),
    },
    workspaceRegistry: {
      getProjectConfig: async () => ({
        success: true,
        data: { resolved: { preservePatterns: { value: ['.env'], from: 'personal' } } },
      }),
    },
  };
}

function expectedBaseRef(g: Scenario['git']): string {
  if (g.kind === 'use-branch') return g.branchName;
  return g.fromBranch.type === 'remote'
    ? `${g.fromBranch.remote.name}/${g.fromBranch.branch}`
    : g.fromBranch.branch;
}

function expectedHostColumns(host: HostRef) {
  return host.type === 'remote'
    ? { location: 'remote', sshConnectionId: host.id }
    : { location: 'local', sshConnectionId: null };
}

describe('prepareCreateTask (property)', () => {
  let fixture: Fixture;
  let counter = 0;

  beforeAll(async () => {
    fixture = await openFixture('empty');
    fixture.sqlite
      .prepare(
        `INSERT INTO ssh_connections (id, name, host, port, username, auth_type)
         VALUES ('ssh-1', 'box', 'box.example', 22, 'dev', 'agent')`
      )
      .run();
    for (const kind of ['local', 'ssh'] as const) {
      const { projectId, repoWs } = PROJECTS[kind];
      await fixture.db.insert(workspaces).values({
        id: repoWs,
        type: kind === 'ssh' ? 'project-ssh' : 'local',
        kind: 'repository',
        location: kind === 'ssh' ? 'remote' : 'local',
        sshConnectionId: kind === 'ssh' ? 'ssh-1' : null,
        path: `/repos/${projectId}`,
      });
      fixture.sqlite
        .prepare(`INSERT INTO projects (id, name, repository_workspace_id) VALUES (?, ?, ?)`)
        .run(projectId, projectId, repoWs);
    }
  });

  afterAll(() => fixture.close());

  it('prepares exactly the base ref, host placement and autoApprove the input asks for', async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (s) => {
        counter += 1;
        const { projectId, repoWs, host } = PROJECTS[s.host];
        const ic = s.initialConversation;
        const params = {
          id: `task-${counter}`,
          projectId,
          taskConfig: {
            version: '1',
            name: 'Task',
            ...(ic && {
              initialConversation: {
                id: `conv-${counter}`,
                provider: 'claude',
                ...ic,
              },
            }),
          },
          workspaceConfig: {
            version: '2',
            git: s.git,
            workspace:
              s.target === 'new-worktree'
                ? { kind: 'new-worktree' }
                : { kind: 'repository-instance', workspaceId: repoWs },
          },
        } as CreateTaskParams;

        const prepared = await prepareCreateTask(
          fixture.db,
          { requireAttached: () => ({ success: true, data: attachedProject(s.host, s) }) } as never,
          { resolveWorktreeRoot: async () => ({ success: true, data: '/worktrees' }) },
          params
        );

        expect(prepared.success).toBe(true);
        if (!prepared.success) return;
        const data = prepared.data;
        expect(data.host).toEqual(host);

        if (s.target === 'new-worktree') {
          expect(data.registryCreate?.baseRef).toBe(expectedBaseRef(s.git));
          expect(data.registryCreate?.branch).toBe(s.git.branchName);
          const publish =
            s.git.kind === 'create-branch' && s.git.pushBranch === true
              ? { remote: s.pushRemote }
              : undefined;
          expect(data.registryCreate?.publish).toEqual(publish);
          expect(data.newWorkspaceValues).toMatchObject({
            kind: 'worktree',
            parentId: repoWs,
            type: host.type === 'remote' ? 'project-ssh' : 'local',
            ...expectedHostColumns(host),
          });
        } else {
          expect(data.workspaceId).toBe(repoWs);
          expect(data.newWorkspaceValues).toBeNull();
          expect(data.registryCreate).toBeUndefined();
        }

        if (!ic) {
          expect(data.convInsert).toBeUndefined();
          expect(data.hostConversationInput).toBeUndefined();
          return;
        }
        expect(data.convInsert).toMatchObject(expectedHostColumns(host));
        const stored = data.convInsert?.config as Record<string, unknown> | undefined;
        const sent = data.hostConversationInput?.config as Record<string, unknown> | undefined;
        for (const config of [stored, sent]) {
          expect(config?.type).toBe(ic.type);
          if (ic.autoApprove === undefined) expect(config).not.toHaveProperty('autoApprove');
          else expect(config?.autoApprove).toBe(ic.autoApprove);
        }
      })
    );
  });
});
