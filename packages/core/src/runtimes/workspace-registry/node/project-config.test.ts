import { describe, expect, it } from 'vitest';
import type { DurableWorkspaceRecord } from './persistence/record-store';
import {
  applyLegacyLifecycleSettingsImport,
  applyPersonalProjectConfigPatch,
  collectProjectConfigSources,
  resolveProjectConfig,
  teamConfigDigest,
  withheldTeamScripts,
} from './project-config';

function record(
  id: string,
  path: string,
  overrides: Partial<DurableWorkspaceRecord> = {}
): DurableWorkspaceRecord {
  return {
    id,
    kind: 'worktree',
    path,
    parentId: 'repo',
    origin: 'registered',
    gitAdminName: null,
    observedStatus: 'present',
    creation: null,
    lastCreateOutcome: null,
    lifecycle: null,
    lastRemovalAttempt: null,
    git: null,
    lastActivatedAt: null,
    createdAt: 1,
    updatedAt: 1,
    lastObservedAt: 1,
    ...overrides,
  };
}

describe('project lifecycle config resolver', () => {
  it('collects team sources root-first by working directory and ignores duplicate paths', () => {
    const records = [
      record('wt-z', '/project/z'),
      record('duplicate', '/project/a'),
      record('repo', '/project', { kind: 'repository', parentId: null }),
      record('wt-a', '/project/a'),
    ];
    const configs = new Map([
      [
        'repo',
        {
          config: { preservePatterns: ['root/**'], scripts: { setup: 'root setup' } },
          parseError: false,
        },
      ],
      [
        'wt-a',
        {
          config: { preservePatterns: [], scripts: { run: 'a run' }, shellSetup: 'a shell' },
          parseError: false,
        },
      ],
      [
        'duplicate',
        {
          config: { scripts: { run: 'duplicate run' } },
          parseError: false,
        },
      ],
      [
        'wt-z',
        {
          config: { scripts: { teardown: 'z teardown' } },
          parseError: false,
        },
      ],
    ]);

    expect(collectProjectConfigSources(records, configs)).toEqual({
      preservePatterns: [
        {
          workspaceId: 'repo',
          path: '/project/.emdash.json',
          value: ['root/**'],
        },
      ],
      prepare: [],
      setup: [
        {
          workspaceId: 'repo',
          path: '/project/.emdash.json',
          value: 'root setup',
        },
      ],
      run: [
        {
          workspaceId: 'duplicate',
          path: '/project/a/.emdash.json',
          value: 'duplicate run',
        },
      ],
      teardown: [
        {
          workspaceId: 'wt-z',
          path: '/project/z/.emdash.json',
          value: 'z teardown',
        },
      ],
      shellSetup: [],
    });
  });

  it('resolves preserve patterns by replacement with an empty built-in fallback', () => {
    expect(
      resolveProjectConfig({
        personalConfig: { preservePatterns: [] },
        workspaceConfig: { preservePatterns: ['team/**'] },
        hostSettings: {},
      }).resolved.preservePatterns
    ).toEqual({ value: [], from: 'personal' });

    expect(
      resolveProjectConfig({
        personalConfig: {},
        workspaceConfig: { preservePatterns: ['team/**'] },
        hostSettings: {},
      }).resolved.preservePatterns
    ).toEqual({ value: ['team/**'], from: 'team' });

    expect(
      resolveProjectConfig({
        personalConfig: {},
        workspaceConfig: {},
        hostSettings: {},
      }).resolved.preservePatterns
    ).toEqual({ value: [], from: 'built-in' });
  });

  it('resolves each field personal > team > host default > built-in with provenance', () => {
    const commands = { setup: 'team setup', run: 'team run', shellSetup: 'team shell' };
    const digest = teamConfigDigest(commands) ?? undefined;
    const resolved = resolveProjectConfig({
      personalConfig: {
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
        scripts: { setup: 'personal setup' },
        autoRunSetup: false,
        approvedTeamConfigDigest: digest,
      },
      workspaceConfig: {
        scripts: { setup: 'team setup', run: 'team run' },
        shellSetup: 'team shell',
      },
      hostSettings: { shellSetup: 'host shell' },
    });

    expect(resolved).toEqual({
      resolved: {
        preservePatterns: { value: [], from: 'built-in' },
        env: {
          value: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
          from: 'personal',
        },
        setup: { value: 'personal setup', from: 'personal' },
        run: { value: 'team run', from: 'team' },
        shellSetup: { value: 'team shell', from: 'team' },
        autoRunSetup: { value: false, from: 'personal' },
        autoRunRun: { value: false, from: 'built-in' },
      },
      teamConfig: { status: 'approved', digest, commands },
    });
  });

  describe('team config approval', () => {
    const team = {
      preservePatterns: ['.env.sample'],
      scripts: { prepare: 'p', setup: 's', run: 'r', teardown: 't' },
      shellSetup: 'source team',
    };
    const digest = teamConfigDigest({ ...team.scripts, shellSetup: team.shellSetup })!;
    const resolve = (
      workspaceConfig: Parameters<typeof resolveProjectConfig>[0]['workspaceConfig'],
      personalConfig: Parameters<typeof resolveProjectConfig>[0]['personalConfig'] = {},
      untrusted = false
    ) =>
      resolveProjectConfig({
        personalConfig,
        workspaceConfig,
        hostSettings: { shellSetup: 'source host' },
        untrusted,
      });

    it('skips every team command while pending and keeps preserve patterns', () => {
      const { resolved, teamConfig } = resolve(team);
      for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
        expect(resolved[script]).toBeUndefined();
      }
      expect(resolved.shellSetup).toEqual({ value: 'source host', from: 'host-default' });
      expect(resolved.preservePatterns).toEqual({ value: ['.env.sample'], from: 'team' });
      expect(teamConfig).toEqual({
        status: 'pending',
        digest,
        commands: { ...team.scripts, shellSetup: team.shellSetup },
      });
    });

    it('keeps personal scripts while pending and reports only the withheld ones', () => {
      const pending = resolve(team, { scripts: { setup: 'mine' } });
      expect(pending.resolved.setup).toEqual({ value: 'mine', from: 'personal' });
      expect(withheldTeamScripts(pending)).toEqual(['prepare', 'run', 'teardown']);

      const approved = resolve(team, { approvedTeamConfigDigest: digest });
      expect(withheldTeamScripts(approved)).toEqual([]);
      expect(approved.resolved.shellSetup).toEqual({ value: 'source team', from: 'team' });
    });

    it('needs no approval when every command is blank', () => {
      for (const config of [
        {},
        { preservePatterns: ['.env'] },
        { scripts: {} },
        { scripts: { prepare: '', setup: '  ', run: '\n\t', teardown: '' }, shellSetup: ' ' },
      ]) {
        const { resolved, teamConfig } = resolve(config);
        expect(teamConfig).toEqual({ status: 'none', digest: null, commands: {} });
        for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
          expect(resolved[script]?.value ?? '').toBe('');
        }
      }
    });

    it('identifies commands by field and exact text, not by file formatting', () => {
      expect(teamConfigDigest({ setup: 'x' })).toMatch(/^[0-9a-f]{64}$/);
      expect(resolve({ scripts: { setup: 'x', run: '' } }).teamConfig.digest).toBe(
        resolve({ scripts: { setup: 'x' }, preservePatterns: ['a'] }).teamConfig.digest
      );
      const digests = [
        { setup: 'x' },
        { run: 'x' },
        { shellSetup: 'x' },
        { setup: 'x ' },
        { setup: 'x', run: 'x' },
      ].map(teamConfigDigest);
      expect(new Set(digests).size).toBe(digests.length);
    });

    it('does not let approval loosen the restrictions on an untrusted worktree', () => {
      const { resolved } = resolve(team, { approvedTeamConfigDigest: digest }, true);
      for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
        expect(resolved[script]).toBeUndefined();
      }
      expect(resolved.shellSetup).toEqual({ value: 'source host', from: 'host-default' });
    });
  });

  it('skips lifecycle scripts and team shell setup for untrusted worktrees', () => {
    const resolved = resolveProjectConfig({
      personalConfig: {
        scripts: {
          prepare: 'personal prepare',
          setup: 'personal setup',
          run: 'personal run',
          teardown: 'personal teardown',
        },
        autoRunSetup: true,
        autoRunRun: true,
      },
      workspaceConfig: {
        scripts: {
          prepare: 'team prepare',
          setup: 'team setup',
          run: 'team run',
          teardown: 'team teardown',
        },
        shellSetup: 'team shell',
      },
      hostSettings: { shellSetup: 'host shell' },
      untrusted: true,
    }).resolved;

    expect(resolved.prepare).toBeUndefined();
    expect(resolved.setup).toBeUndefined();
    expect(resolved.run).toBeUndefined();
    expect(resolved.teardown).toBeUndefined();
    expect(resolved.shellSetup).toEqual({ value: 'host shell', from: 'host-default' });
    expect(resolved.autoRunSetup.value).toBe(false);
    expect(resolved.autoRunRun.value).toBe(false);
  });

  it('uses the host shell default when the workspace has no shell setup', () => {
    const resolved = resolveProjectConfig({
      personalConfig: {},
      workspaceConfig: {},
      hostSettings: { shellSetup: 'host shell' },
    });
    expect(resolved.resolved.shellSetup).toEqual({
      value: 'host shell',
      from: 'host-default',
    });
  });

  it('patches personal fields without migration semantics', () => {
    const current = {
      preservePatterns: ['old/**'],
      env: { OLD: 'value' },
      scripts: { setup: 'personal setup' },
      autoRunRun: true,
    };
    expect(
      applyPersonalProjectConfigPatch(current, {
        workspaceId: 'repo',
        patch: {
          preservePatterns: [],
          env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
          scripts: { setup: null, run: 'pnpm dev' },
          autoRunRun: false,
        },
      })
    ).toEqual({
      preservePatterns: [],
      env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
      scripts: { run: 'pnpm dev' },
    });

    expect(
      applyPersonalProjectConfigPatch(current, {
        workspaceId: 'repo',
        patch: { env: {} },
      })
    ).toEqual({
      preservePatterns: ['old/**'],
      scripts: { setup: 'personal setup' },
      autoRunRun: true,
    });
  });

  it('imports legacy settings only where personal fields are absent', () => {
    const current = {
      preservePatterns: ['personal/**'],
      scripts: { setup: 'personal setup' },
      autoRunRun: true,
    };
    expect(
      applyLegacyLifecycleSettingsImport(current, {
        workspaceId: 'repo',
        settings: {
          preservePatterns: [],
          scripts: { setup: 'legacy setup', teardown: 'legacy teardown' },
          autoRunRun: false,
        },
      })
    ).toEqual({
      preservePatterns: ['personal/**'],
      scripts: { setup: 'personal setup', teardown: 'legacy teardown' },
      autoRunRun: true,
    });

    expect(
      applyLegacyLifecycleSettingsImport(
        {},
        { workspaceId: 'repo', settings: { preservePatterns: [] } }
      )
    ).toEqual({ preservePatterns: [] });
  });
});
