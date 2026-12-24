// @vitest-environment jsdom

import type { GitRemote } from '@emdash/core/runtimes/git/api';
import { err, ok, type Result } from '@emdash/shared';
import { deferred } from '@emdash/shared/testing';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectSettingsDomainPatch,
  ProjectSettingsDomains,
  ProjectSettingsError,
  ProjectSettingsPage,
} from '../../../api/project-settings-page';
import { useProjectSettingsForm } from './use-project-settings-form';

vi.mock('@emdash/ui/react/primitives', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

vi.mock('@core/manifests/browser/modal-api', () => ({
  useOpenModal: () => vi.fn(),
}));

const origin: GitRemote = { name: 'origin', url: 'git@github.com:example/repo.git' };

function domains(setup: string): ProjectSettingsDomains {
  return {
    lifecycle: {
      personal: { scripts: { setup } },
      team: {},
      resolved: {
        setup: { value: setup, from: 'personal' },
        autoRunSetup: { value: true, from: 'built-in' },
        autoRunRun: { value: false, from: 'built-in' },
      },
      sources: { prepare: [], setup: [], run: [], teardown: [] },
      writeTargets: [],
      teamConfigBlock: null,
    },
    fileHandling: {
      personal: {},
      team: {},
      resolved: { preservePatterns: { value: [], from: 'built-in' } },
      sources: [],
      writeTargets: [],
    },
    environment: {
      personal: {},
      resolved: { env: { value: {}, from: 'built-in' } },
    },
    gitIdentity: { stored: {} },
    integrationAccounts: { stored: {} },
    placement: {
      stored: {},
      layers: {
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '/built-in/worktrees',
        homeDirectory: '/home/test',
        hostTmux: null,
        appDefaultTmux: false,
      },
      resolved: {
        worktreeRoot: {
          value: '/built-in/worktrees',
          provenance: { kind: 'inferred', from: 'built-in default' },
        },
        tmux: { value: false, provenance: { kind: 'inferred', from: 'app default' } },
      },
    },
  };
}

function page(saved: ProjectSettingsDomains): ProjectSettingsPage {
  return {
    durable: {
      gitIdentity: saved.gitIdentity,
      integrationAccounts: saved.integrationAccounts,
      placement: { stored: saved.placement.stored },
    },
    host: {
      kind: 'observed',
      observedAt: 1,
      value: {
        domains: {
          lifecycle: saved.lifecycle,
          fileHandling: saved.fileHandling,
          environment: saved.environment,
          placement: {
            layers: saved.placement.layers,
            resolved: saved.placement.resolved,
          },
        },
        configMigrations: [],
        shouldPromptConfigMigration: false,
      },
    },
  };
}

type SaveResult = Result<ProjectSettingsPage, ProjectSettingsError>;

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('useProjectSettingsForm', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  let current: ReturnType<typeof useProjectSettingsForm>;

  function createHarness(
    save: (patch: ProjectSettingsDomainPatch) => Promise<SaveResult>,
    onSuccess = vi.fn()
  ) {
    return ({ value }: { value: ProjectSettingsDomains }) => {
      current = useProjectSettingsForm({
        domains: value,
        remotes: [origin],
        configMigrations: [],
        onSuccess,
        save,
        writeConfigToRepo: vi.fn(),
        migrateProjectConfig: vi.fn(),
      });
      return null;
    };
  }

  function pendingForm(initial = domains('A')) {
    const pending = deferred<SaveResult>();
    const save = vi.fn((_patch: ProjectSettingsDomainPatch) => pending.promise);
    const onSuccess = vi.fn();
    const Harness = createHarness(save, onSuccess);
    const render = (value: ProjectSettingsDomains, key = 'one') =>
      act(() => root.render(createElement(Harness, { value, key })));
    render(initial);
    let saving: Promise<void>;
    const start = () => {
      act(() => {
        saving = current.handleSave();
      });
    };
    const finish = (result: SaveResult) =>
      act(async () => {
        pending.resolve(result);
        await saving;
      });
    return { start, finish, save, render, onSuccess };
  }

  it('does not roll back a concurrent lifecycle update when saving a touched git field', async () => {
    const save = vi.fn(async (_patch: ProjectSettingsDomainPatch) => ok(page(domains('setup C'))));
    const Harness = createHarness(save);

    await act(async () => root.render(createElement(Harness, { value: domains('setup A') })));
    act(() => current?.updateGitIdentity('baseRemote', 'origin'));
    await act(async () => root.render(createElement(Harness, { value: domains('setup C') })));
    await act(async () => current?.handleSave());

    expect(save).toHaveBeenCalledWith({
      gitIdentity: { stored: { baseRemote: 'origin' } },
    });
  });

  it('rebases onto the saved page when nothing is edited during the save', async () => {
    const { start, render, finish } = pendingForm(domains('setup A'));
    act(() => current.updateLifecycle('scriptSetup', 'setup B'));
    start();
    expect(current.saveStatus).toBe('saving');
    render(domains('setup B'));
    await finish(ok(page(domains('setup B'))));
    expect(current.form.lifecycle.scriptSetup).toBe('setup B');
    expect(current.dirty).toBe(false);
    expect(current.saveStatus).toBe('saved');
  });

  it('keeps edits made while a save is in flight', async () => {
    const { start, render, finish, save } = pendingForm(domains('setup A'));
    act(() => current.updateLifecycle('scriptSetup', 'setup B'));
    start();
    expect(current.saveStatus).toBe('saving');
    act(() => current.updateLifecycle('scriptRun', 'pnpm dev'));
    render(domains('setup B'));
    await finish(ok(page(domains('setup B'))));
    expect(current.form.lifecycle.scriptSetup).toBe('setup B');
    expect(current.form.lifecycle.scriptRun).toBe('pnpm dev');
    expect(current.dirty).toBe(true);
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      lifecycle: { personal: { scripts: { run: 'pnpm dev' } } },
    });
  });

  it('locks Save and Undo synchronously for every caller while leaving inputs editable', async () => {
    const { start, finish, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    const oldSave = current.handleSave;
    const oldUndo = current.handleUndo;
    act(() => {
      start();
      void oldSave();
    });
    expect(save).toHaveBeenCalledTimes(1);
    act(() => current.updateLifecycle('scriptRun', 'run'));
    expect(current.saveStatus).toBe('saving');
    act(() => {
      oldUndo();
      current.handleUndo();
      void current.handleSave();
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(current.form.lifecycle).toMatchObject({ scriptSetup: 'B', scriptRun: 'run' });
    await finish(ok(page(domains('B'))));
    expect(current.saveStatus).toBe('idle');
    expect(current.dirty).toBe(true);
    act(() => current.handleUndo());
    expect(current.form.lifecycle).toMatchObject({ scriptSetup: 'B', scriptRun: '' });
    expect(current.dirty).toBe(false);
  });

  it('uses the canonical page for untouched fields and retains whole replacement arrays', async () => {
    const { start, finish, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', ' B '));
    start();
    act(() => current.updateEnvironment('variables', [{ key: 'MODE', value: 'test' }]));
    act(() => current.updateFileHandling('preservePatterns', '*.log\n.env'));
    await finish(ok(page(domains('B'))));
    expect(current.form.lifecycle.scriptSetup).toBe('B');
    expect(current.form.environment.variables).toEqual([{ key: 'MODE', value: 'test' }]);
    expect(current.form.fileHandling.preservePatterns).toBe('*.log\n.env');
    expect(current.saveStatus).toBe('idle');
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      fileHandling: { personal: { preservePatterns: ['*.log', '.env'] } },
      environment: { personal: { env: { MODE: 'test' } } },
    });
  });

  it('keeps canonical values on a clean save even before the live page catches up', async () => {
    const { start, finish, render } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', ' B '));
    start();
    await finish(ok(page(domains('B'))));
    expect(current.form.lifecycle.scriptSetup).toBe('B');
    expect(current.dirty).toBe(false);
    expect(current.saveStatus).toBe('saved');
    render(domains('later'));
    expect(current.form.lifecycle.scriptSetup).toBe('later');
    render(domains('A'));
    expect(current.form.lifecycle.scriptSetup).toBe('A');
  });

  it('preserves a revert to the old baseline across a live push and subsequent typing', async () => {
    const { start, finish, render, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    start();
    act(() => current.updateLifecycle('scriptSetup', 'A'));
    render(domains('B'));
    expect(current.form.lifecycle.scriptSetup).toBe('A');
    act(() => current.updateLifecycle('scriptRun', 'run'));
    await finish(ok(page(domains('B'))));
    expect(current.dirty).toBe(true);
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      lifecycle: { personal: { scripts: { setup: 'A', run: 'run' } } },
    });
  });

  it('retains the submitted and newer edits for retry after a partial failure', async () => {
    const { start, finish, render, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    act(() => current.updatePlacement('worktreeDirectory', '/bad'));
    start();
    render(domains('B')); // The registry wrote B before the overall request failed.
    act(() => current.updateLifecycle('scriptRun', 'run'));
    act(() => current.handleUndo());
    await finish(err({ type: 'invalid-worktree-directory' }));
    expect(current.worktreeDirectoryError).toBe('Invalid worktree directory');
    expect(current.dirty).toBe(true);
    expect(current.form.lifecycle).toMatchObject({ scriptSetup: 'B', scriptRun: 'run' });
    expect(current.form.placement.worktreeDirectory).toBe('/bad');
    act(() => current.updatePlacement('worktreeDirectory', '/fixed'));
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      lifecycle: { personal: { scripts: { setup: 'B', run: 'run' } } },
      placement: { stored: { worktreeRoot: '/fixed' } },
    });
  });

  it('keeps a failed save retryable even if the only edit reverted a partially persisted field', async () => {
    const { start, finish, render, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    start();
    act(() => current.updateLifecycle('scriptSetup', 'A'));
    render(domains('B'));
    await finish(err({ type: 'error' }));
    expect(current.saveStatus).toBe('error');
    expect(current.form.lifecycle.scriptSetup).toBe('A');
    expect(current.dirty).toBe(true);
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({ lifecycle: { personal: { scripts: { setup: 'A' } } } });
  });

  it('keeps the setup revert retryable after clearing the invalid worktree directory', async () => {
    const { start, finish, render, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    act(() => current.updatePlacement('worktreeDirectory', '/bad'));
    start();
    act(() => current.updateLifecycle('scriptSetup', 'A'));
    render(domains('B'));
    await finish(err({ type: 'invalid-worktree-directory' }));
    expect(current.worktreeDirectoryError).toBe('Invalid worktree directory');

    act(() => current.updatePlacement('worktreeDirectory', ''));
    expect(current.worktreeDirectoryError).toBeNull();
    expect(current.form.lifecycle.scriptSetup).toBe('A');
    expect(current.dirty).toBe(true);
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      lifecycle: { personal: { scripts: { setup: 'A' } } },
      placement: { stored: { worktreeRoot: null } },
    });
  });

  it('keeps the setup revert retryable after an unrelated edit clears the general error', async () => {
    const { start, finish, render, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    start();
    act(() => current.updateLifecycle('scriptSetup', 'A'));
    act(() => current.updateLifecycle('scriptRun', 'temp'));
    render(domains('B'));
    await finish(err({ type: 'error' }));
    expect(current.saveStatus).toBe('error');

    act(() => current.updateLifecycle('scriptRun', ''));
    expect(current.saveStatus).toBe('idle');
    expect(current.form.lifecycle.scriptSetup).toBe('A');
    expect(current.dirty).toBe(true);
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      lifecycle: { personal: { scripts: { setup: 'A', run: null } } },
    });
  });

  it.each(['Reset', 'a successful retry'])('follows live values again after %s', async (action) => {
    const { start, finish, render, save } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    start();
    act(() => current.updateLifecycle('scriptSetup', 'A'));
    render(domains('B'));
    await finish(err({ type: 'error' }));
    expect(current.dirty).toBe(true);
    if (action === 'Reset') {
      act(() => current.handleUndo());
      expect(current.form.lifecycle.scriptSetup).toBe('B');
    } else {
      save.mockResolvedValueOnce(ok(page(domains('A'))));
      await act(() => current.handleSave());
      expect(current.saveStatus).toBe('saved');
      expect(current.form.lifecycle.scriptSetup).toBe('A');
    }
    expect(current.dirty).toBe(false);
    render(domains('C'));
    expect(current.form.lifecycle.scriptSetup).toBe('C');

    // Touch a field again: an empty touched set alone must not be hiding a stale retry flag.
    act(() => current.updateLifecycle('scriptRun', 'temp'));
    render(domains('D'));
    act(() => current.updateLifecycle('scriptRun', ''));
    expect(current.form.lifecycle.scriptSetup).toBe('D');
    expect(current.dirty).toBe(false);
  });

  it('ignores a completion after the project key unmounts the submitting form', async () => {
    const { start, finish, render, onSuccess } = pendingForm();
    act(() => current.updateLifecycle('scriptSetup', 'B'));
    start();
    render(domains('other project'), 'two');
    act(() => current.updateLifecycle('scriptRun', 'other edit'));
    await finish(ok(page(domains('B'))));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(current.form.lifecycle).toMatchObject({
      scriptSetup: 'other project',
      scriptRun: 'other edit',
    });
    expect(current.saveStatus).toBe('idle');
  });

  it('retries only real differences, including a necessary inherit tombstone', async () => {
    const initial = domains('A');
    initial.environment.personal.env = { MODE: 'test' };
    initial.integrationAccounts.stored = { linear: { kind: 'none' }, jira: { kind: 'none' } };
    const { start, finish, save } = pendingForm(initial);
    act(() => current.updateGitIdentity('branchPrefix', ' /team/ '));
    start();
    act(() => current.updateGitIdentity('branchPrefix', 'team'));
    act(() => current.updateEnvironment('variables', [{ value: 'test', key: 'MODE' }]));
    act(() => current.updateIntegrationAccounts('jira', { kind: 'none' }));
    act(() => current.updateIntegrationAccounts('github', { kind: 'none' }));
    act(() => current.updateIntegrationAccounts('github', null)); // Already inherited.
    act(() => current.updateIntegrationAccounts('linear', null)); // Must clear stored choice.
    const canonical = { ...initial, gitIdentity: { stored: { branchPrefix: 'team' } } };
    await finish(ok(page(canonical)));
    expect(current.form.integrationAccounts).toEqual({ linear: null, jira: { kind: 'none' } });
    expect(current.dirty).toBe(true);
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({ integrationAccounts: { stored: { linear: null } } });
  });

  it('distinguishes explicit empty and false values from inheritance after save', async () => {
    const { start, finish, save } = pendingForm();
    act(() => current.updateGitIdentity('branchPrefix', 'some-prefix'));
    start();
    act(() => current.updateGitIdentity('branchPrefix', ''));
    act(() => current.updatePlacement('tmux', false));
    act(() => current.updateIntegrationAccounts('github', null));
    await finish(ok(page(domains('A'))));
    await act(() => current.handleSave());
    expect(save).toHaveBeenLastCalledWith({
      gitIdentity: { stored: { branchPrefix: '' } },
      placement: { stored: { tmux: false } },
    });
  });

  it('uses the latest host fields if the save returns no host observation', async () => {
    const { start, finish, render } = pendingForm();
    act(() => current.updateGitIdentity('baseRemote', 'origin'));
    start();
    render(domains('latest'));
    act(() => current.updateLifecycle('scriptRun', 'new edit'));
    await finish(ok({ ...page(domains('ignored')), host: { kind: 'never-observed' } }));
    expect(current.form.lifecycle).toMatchObject({ scriptSetup: 'latest', scriptRun: 'new edit' });
  });
});
