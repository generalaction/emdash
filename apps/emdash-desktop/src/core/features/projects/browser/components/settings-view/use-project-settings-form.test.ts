// @vitest-environment jsdom

import type { GitRemote } from '@emdash/core/runtimes/git/api';
import { ok, type Result } from '@emdash/shared';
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

  let current: ReturnType<typeof useProjectSettingsForm> | undefined;

  function createHarness(save: (patch: ProjectSettingsDomainPatch) => Promise<SaveResult>) {
    return ({ value }: { value: ProjectSettingsDomains }) => {
      current = useProjectSettingsForm({
        domains: value,
        remotes: [origin],
        configMigrations: [],
        onSuccess: vi.fn(),
        save,
        writeConfigToRepo: vi.fn(),
        migrateProjectConfig: vi.fn(),
      });
      return null;
    };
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
    let resolveSave: (result: SaveResult) => void = () => {};
    const save = vi.fn(
      (_patch: ProjectSettingsDomainPatch) =>
        new Promise<SaveResult>((resolve) => {
          resolveSave = resolve;
        })
    );
    const Harness = createHarness(save);

    await act(async () => root.render(createElement(Harness, { value: domains('setup A') })));
    act(() => current?.updateLifecycle('scriptSetup', 'setup B'));
    let saving: Promise<void> | undefined;
    act(() => {
      saving = current?.handleSave();
    });
    expect(current?.saveStatus).toBe('saving');

    await act(async () => root.render(createElement(Harness, { value: domains('setup B') })));
    await act(async () => {
      resolveSave(ok(page(domains('setup B'))));
      await saving;
    });

    expect(current?.form.lifecycle.scriptSetup).toBe('setup B');
    expect(current?.dirty).toBe(false);
    expect(current?.saveStatus).toBe('saved');
  });

  it('keeps edits made while a save is in flight', async () => {
    let resolveSave: (result: SaveResult) => void = () => {};
    const save = vi.fn(
      (_patch: ProjectSettingsDomainPatch) =>
        new Promise<SaveResult>((resolve) => {
          resolveSave = resolve;
        })
    );
    const Harness = createHarness(save);

    await act(async () => root.render(createElement(Harness, { value: domains('setup A') })));
    act(() => current?.updateLifecycle('scriptSetup', 'setup B'));
    let saving: Promise<void> | undefined;
    act(() => {
      saving = current?.handleSave();
    });
    expect(current?.saveStatus).toBe('saving');

    act(() => current?.updateLifecycle('scriptRun', 'pnpm dev'));
    await act(async () => root.render(createElement(Harness, { value: domains('setup B') })));
    await act(async () => {
      resolveSave(ok(page(domains('setup B'))));
      await saving;
    });

    expect(current?.form.lifecycle.scriptSetup).toBe('setup B');
    expect(current?.form.lifecycle.scriptRun).toBe('pnpm dev');
    expect(current?.dirty).toBe(true);

    act(() => {
      saving = current?.handleSave();
    });
    await act(async () => {
      resolveSave(ok(page(domains('setup B'))));
      await saving;
    });

    expect(save).toHaveBeenLastCalledWith({
      lifecycle: { personal: { scripts: { run: 'pnpm dev' } } },
    });
  });
});
