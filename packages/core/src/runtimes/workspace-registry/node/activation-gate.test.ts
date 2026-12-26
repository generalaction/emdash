import { describe, expect, it } from 'vitest';
import { WorkspaceActivationManager } from './activation';
import type { WorkspaceScriptRunner } from './scripts-plane';

// The artifact gate (dependency gating, spec: workspace-activation-speed): prepare and
// the setup→run chain wait for the background artifact clone to settle; workspaces
// without those scripts never wait.

function manager(options: {
  scripts: Record<string, string>;
  awaitArtifacts: (id: string) => Promise<void>;
  onRun: (script: string) => void;
}) {
  const runner: WorkspaceScriptRunner = {
    run: async (input) => {
      options.onRun(input.id);
      return { status: 'succeeded', outputTail: '' };
    },
  };
  return new WorkspaceActivationManager({
    publishActivation: () => undefined,
    setNotice: () => undefined,
    clearNotice: () => undefined,
    resetScriptSteps: () => undefined,
    recordScriptStep: () => undefined,
    recordActivated: async () => undefined,
    awaitArtifacts: options.awaitArtifacts,
    resolveLifecycleConfig: async () => ({
      scripts: options.scripts,
      shellSetup: '',
      env: {},
      autoRunSetup: true,
      autoRunRun: true,
    }),
    runner,
  });
}

describe('activation artifact gate', () => {
  it('honors personal auto-run toggles while leaving prepare enabled', async () => {
    const ran: Array<{ id: string; env: Record<string, string> }> = [];
    const activation = new WorkspaceActivationManager({
      publishActivation: () => undefined,
      setNotice: () => undefined,
      clearNotice: () => undefined,
      resetScriptSteps: () => undefined,
      recordScriptStep: () => undefined,
      recordActivated: async () => undefined,
      awaitArtifacts: async () => undefined,
      resolveLifecycleConfig: async () => ({
        scripts: { prepare: 'prepare', setup: 'setup', run: 'run' },
        shellSetup: '',
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
        autoRunSetup: false,
        autoRunRun: false,
      }),
      runner: {
        run: async (input) => {
          ran.push({ id: input.id, env: input.env });
          return { status: 'succeeded', outputTail: '' };
        },
      },
    });

    await activation.activate('ws', '/tmp/ws');
    expect(ran).toEqual([
      {
        id: 'prepare',
        env: { CLAUDE_CONFIG_DIR: '/tmp/claude-project' },
      },
    ]);
    await activation.deactivate('ws');
  });

  it('prepare waits for the clone gate, then runs', async () => {
    const events: string[] = [];
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const activation = manager({
      scripts: { prepare: 'install' },
      awaitArtifacts: async () => {
        events.push('gate-awaited');
        await gate;
      },
      onRun: (script) => events.push(`run:${script}`),
    });

    const activate = activation.activate('ws', '/tmp/ws');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual(['gate-awaited']);

    releaseGate();
    await activate;
    expect(events).toContain('run:prepare');
    await activation.deactivate('ws');
  });

  it('a workspace without prepare/setup/run never awaits the gate', async () => {
    let gateAwaited = 0;
    const activation = manager({
      scripts: {},
      awaitArtifacts: async () => {
        gateAwaited += 1;
      },
      onRun: () => undefined,
    });

    await activation.activate('ws', '/tmp/ws');
    expect(gateAwaited).toBe(0);
    await activation.deactivate('ws');
  });
});
