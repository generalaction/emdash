import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { ProjectSettingsDomains } from '../../../api/project-settings-page';
import '@emdash/ui/style.css';

vi.mock('@core/features/source-control/api/browser/stores/source-control-selectors', () => ({
  getGitRepositoryStore: () => undefined,
}));
vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: vi.fn(), dismiss: vi.fn() }),
  useOpenModal: () => vi.fn(),
}));
vi.mock('./sections/base-project-settings-section', () => ({
  BaseProjectSettingsSection: () => null,
}));

const { ProjectSettingsForm } = await import('./project-settings-form');

describe('Project environment variables', () => {
  let host: HTMLDivElement;
  let root: Root;
  const save = vi.fn(async (_patch: unknown) => ({
    success: false as const,
    error: { type: 'error' as const },
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    flushSync(() =>
      root.render(
        <ProjectSettingsForm
          projectId="project-1"
          projectType="local"
          domains={domains({ KEPT: 'kept value' })}
          configMigrations={[]}
          hostActionReason={null}
          hostObservationKind="fresh"
          onSuccess={vi.fn()}
          save={save}
          writeConfigToRepo={vi.fn()}
          migrateProjectConfig={vi.fn()}
          approveTeamConfig={vi.fn()}
          revokeTeamConfigApproval={vi.fn()}
        />
      )
    );
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  const saveButton = () => page.getByRole('button', { name: 'Save settings' });
  const field = (index: number, part: 'name' | 'value') =>
    page.getByPlaceholder(part === 'name' ? 'KEY' : 'value', { exact: true }).nth(index - 1);
  async function addVariable(name: string, value: string) {
    await page.getByRole('button', { name: 'Add variable' }).click();
    if (name) await userEvent.fill(field(2, 'name'), name);
    await userEvent.fill(field(2, 'value'), value);
  }

  it('blocks save for an invalid env var name', async () => {
    await addVariable('MY-VAR', 'secret');

    await expect.element(page.getByText('"MY-VAR" is not a valid name.')).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    expect(save).not.toHaveBeenCalled();
    await expect.element(field(2, 'value')).toHaveValue('secret');

    await userEvent.fill(field(2, 'name'), 'MY_VAR');
    await saveButton().click();
    expect(save).toHaveBeenCalledExactlyOnceWith({
      environment: { personal: { env: { KEPT: 'kept value', MY_VAR: 'secret' } } },
    });
  });

  it.each([
    ['', 'Enter a name for every variable that has a value.'],
    ['KEPT', '"KEPT" is set more than once.'],
  ])('blocks a save that would drop a value (name: "%s")', async (name, message) => {
    await addVariable(name, 'secret');

    await expect.element(page.getByText(message)).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();
  });
});

function domains(env: Record<string, string>): ProjectSettingsDomains {
  return {
    lifecycle: {
      personal: {},
      team: {},
      resolved: {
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
    environment: { personal: { env }, resolved: { env: { value: env, from: 'personal' } } },
    gitIdentity: { stored: {} },
    integrationAccounts: { stored: {} },
    placement: {
      stored: {},
      layers: {
        hostWorktreeRoot: null,
        builtInWorktreeRoot: '/worktrees',
        homeDirectory: '/home/test',
        hostTmux: null,
        appDefaultTmux: false,
      },
      resolved: {
        worktreeRoot: {
          value: '/worktrees',
          provenance: { kind: 'inferred', from: 'built-in default' },
        },
        tmux: { value: false, provenance: { kind: 'inferred', from: 'app default' } },
      },
    },
  };
}
