import { execFileSync } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SleepOptions } from '@emdash/shared/scheduling';
import { ManualClock } from '@emdash/shared/testing';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TempStoreHandle } from '#primitives/sqlite-store/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- contract tests wire a real scripts runtime behind the registry, mirroring host composition (activation-scripts-via-terminals spec)
import { scriptsContract } from '#runtimes/scripts/api';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { createScriptsController } from '#runtimes/scripts/node/api/controller';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ScriptsRuntime } from '#runtimes/scripts/node/runtime';
// oxlint-disable-next-line emdash/core-module-boundaries -- see above
import { ChildProcessPtySpawner } from '#runtimes/scripts/node/script-test-support';
import { workspaceRegistryContract } from '#runtimes/workspace-registry/api';
import { COPY_STOP_TIMEOUT_MS } from '#runtimes/workspace-registry/node/background-steps';
import { createRegistryGitContext } from '#runtimes/workspace-registry/node/git-context';
import type { GitWork } from '#runtimes/workspace-registry/node/git-schedule';
import {
  workspaceRegistryStore,
  type WorkspaceRegistryDb,
} from '#runtimes/workspace-registry/node/persistence/store';
import { WorkspaceRegistryRuntime } from '#runtimes/workspace-registry/node/runtime';
import { LocalAttachmentStore } from '#services/attachments/node/local-attachment-store';
import { createWorkspaceRegistryController } from './controller';

// A copy cancelled while the same run's push is still in flight is copied again before the
// workspace's setup script runs: activating after a deactivate (archive and restore), a
// Clean Artifacts, or a delete refused as busy never starts setup without the preserved files.
// Deterministic: background budget slots wait for the test's gate, the push waits on a FIFO,
// and the setup script reports through a FIFO whether it saw the preserved file.

const TEST_USER_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
);

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

// POSIX only: FIFOs and shell scripts.
describe.skipIf(process.platform === 'win32')(
  'workspace registry: a cancelled copy is replayed before setup',
  () => {
    let root: string;
    let repoPath: string;
    let worktreePath: string;
    let pushFifo: string;
    let setupFifo: string;
    let handle: TempStoreHandle<WorkspaceRegistryDb>;
    let clock: ManualClock;
    let scriptsRuntime: ScriptsRuntime;
    let scriptsWire: TestWire<typeof scriptsContract>;
    let runtime: WorkspaceRegistryRuntime;
    let wire: TestWire<typeof workspaceRegistryContract>;
    let openGate: () => void;
    let verbWaitsForCopy: Promise<void>;
    const inFlight: Array<Promise<unknown>> = [];

    beforeEach(async () => {
      root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-copy-replay-')));
      handle = await workspaceRegistryStore.openTemp();
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      // A fixed budget: by default it has one slot per core, and on one core the held push
      // would keep the cancelled copy (and so the verbs) waiting, which is not under test here.
      const gitContext = createRegistryGitContext({ capacity: 4 });
      const run = gitContext.schedule.run.bind(gitContext.schedule);
      gitContext.schedule.run = (<T>(work: GitWork, task: () => Promise<T> | T): Promise<T> => {
        if (work.tier !== 'background') return run(work, task);
        const result = gate.then(() => run(work, task));
        inFlight.push(result.catch(() => undefined));
        return result;
      }) as typeof gitContext.schedule.run;
      clock = new ManualClock(10_000);
      const sleep = clock.sleep.bind(clock);
      let waiting = () => {};
      verbWaitsForCopy = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      clock.sleep = (delayMs: number, options?: SleepOptions) => {
        if (delayMs === COPY_STOP_TIMEOUT_MS) waiting();
        return sleep(delayMs, options);
      };
      scriptsRuntime = new ScriptsRuntime({
        spawner: new ChildProcessPtySpawner(),
        userEnv: async () => TEST_USER_ENV,
      });
      scriptsWire = createTestWire(scriptsContract, createScriptsController(scriptsRuntime));
      runtime = new WorkspaceRegistryRuntime({
        attachments: new LocalAttachmentStore(path.join(root, 'attachments')),
        handle,
        clock,
        gitContext,
        killSessions: async () => undefined,
        scripts: scriptsWire.client,
      });
      wire = createTestWire(workspaceRegistryContract, createWorkspaceRegistryController(runtime));

      // The push to `fork` blocks in its receive-pack until the test writes to a FIFO.
      pushFifo = path.join(root, 'push.fifo');
      setupFifo = path.join(root, 'setup.fifo');
      execFileSync('mkfifo', [pushFifo, setupFifo]);
      const receivePack = path.join(root, 'receive-pack');
      await fs.writeFile(
        receivePack,
        `#!/bin/sh\ncat '${pushFifo}' > /dev/null\nexec git-receive-pack "$@"\n`,
        { mode: 0o755 }
      );
      const fork = path.join(root, 'fork.git');
      git(root, 'init', '--bare', '--initial-branch=main', fork);
      repoPath = path.join(root, 'repo');
      await fs.mkdir(repoPath);
      git(repoPath, 'init', '--initial-branch=main');
      await fs.writeFile(path.join(repoPath, '.gitignore'), '.env\n');
      git(repoPath, 'add', '.');
      git(repoPath, 'commit', '-m', 'initial');
      git(repoPath, 'remote', 'add', 'fork', fork);
      git(repoPath, 'config', 'remote.fork.receivepack', receivePack);
      await fs.writeFile(path.join(repoPath, '.env'), 'SECRET=1\n');
      await wire.client.createWorkspace({ workspaceId: 'ws-repo', path: repoPath });
      await wire.client.patchPersonalProjectConfig({
        workspaceId: 'ws-repo',
        patch: {
          preservePatterns: ['.env'],
          scripts: {
            setup: `if [ -f .env ]; then echo present; else echo missing; fi > '${setupFifo}'`,
          },
        },
      });

      worktreePath = path.join(root, 'wt');
      const created = await wire.client.createWorktree({
        workspaceId: 'ws-wt',
        repositoryId: 'ws-repo',
        branch: 'feature/wt',
        baseRef: 'main',
        path: worktreePath,
        preservePatterns: [],
        publish: { remote: 'fork' },
      });
      expect(created).toMatchObject({ success: true });
    });

    afterEach(async () => {
      openGate();
      // Let a push still waiting in its receive-pack finish.
      await fs
        .open(pushFifo, constants.O_WRONLY | constants.O_NONBLOCK)
        .then((fifo) => fifo.close())
        .catch(() => undefined);
      await Promise.all(inFlight);
      wire.dispose();
      runtime.dispose();
      scriptsWire.dispose();
      scriptsRuntime.dispose();
      handle.close();
      await fs.rm(root, { recursive: true, force: true });
    });

    /** Stops the copy the way each verb does, while the run's push is still in flight. */
    const cancellations: Array<[string, () => Promise<unknown>]> = [
      [
        'deactivating (archive)',
        async () => {
          const deactivating = wire.client.deactivateWorkspace({ workspaceId: 'ws-wt' });
          await verbWaitsForCopy;
          openGate();
          return await deactivating;
        },
      ],
      [
        'cleaning artifacts',
        async () => {
          const cleaning = wire.client.cleanArtifacts({ workspaceId: 'ws-wt' });
          await verbWaitsForCopy;
          openGate();
          return await cleaning;
        },
      ],
      [
        'a delete refused as busy',
        async () => {
          const deleting = wire.client.deleteWorktree({ workspaceId: 'ws-wt', deleteBranch: true });
          await verbWaitsForCopy;
          await clock.advanceBy(COPY_STOP_TIMEOUT_MS);
          const refused = await deleting;
          expect(refused).toMatchObject({ success: false, error: { class: 'transient' } });
          openGate();
          return refused;
        },
      ],
    ];

    it.each(cancellations)(
      'after %s, activating copies again before setup runs',
      async (_, cancel) => {
        await cancel();

        expect(await wire.client.activateWorkspace({ workspaceId: 'ws-wt' })).toMatchObject({
          success: true,
        });
        // A second activation in a row joins the same copy.
        expect(await wire.client.activateWorkspace({ workspaceId: 'ws-wt' })).toMatchObject({
          success: true,
        });

        // The push may finish now; setup must still have waited for the fresh copy.
        await fs.writeFile(pushFifo, 'go\n');
        expect((await fs.readFile(setupFifo, 'utf8')).trim()).toBe('present');
        expect(await fs.readFile(path.join(worktreePath, '.env'), 'utf8')).toBe('SECRET=1\n');
      },
      20_000
    );
  }
);
