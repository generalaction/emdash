import { err, ok } from '@emdash/shared';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { visibleCommandText } from './command-list';
import { ProjectConfigImportModal } from './project-config-import-modal';
import { TeamConfigApproval } from './team-config-approval';

vi.mock('@core/manifests/browser/modal-api', () => ({
  useModalController: () => ({ complete: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock('@core/primitives/keybindings/browser/confirm-button', () => ({
  ConfirmButton: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
}));
vi.mock('@core/primitives/modals/react', () => ({ defineModal: () => () => ({}) }));
vi.mock('@emdash/ui/react/primitives', async (importOriginal) => {
  const pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ...(await importOriginal<object>()),
    Dialog: { Header: pass, Title: pass, Body: pass, Footer: pass },
  };
});

const commands = {
  prepare: `echo ${'long '.repeat(200)}end`,
  setup: 'first\nsecond',
  run: 'pnpm dev',
  teardown: 'docker compose down',
  shellSetup: 'source .env.sh',
};

describe('team config review', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeAll(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
  });
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  const shownCommands = () =>
    Object.fromEntries(
      [...host.querySelectorAll<HTMLElement>('[data-command]')].map((element) => [
        element.dataset.command,
        element.textContent,
      ])
    );
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find((element) => element.textContent?.includes(label));

  async function render(props: Partial<Parameters<typeof TeamConfigApproval>[0]>) {
    const actions = {
      approveTeamConfig: vi.fn(async () => ok<void>()),
      revokeTeamConfigApproval: vi.fn(async () => ok<void>()),
    };
    await act(async () =>
      root.render(<TeamConfigApproval teamConfigBlock={null} {...actions} {...props} />)
    );
    return actions;
  }

  it('shows every command in full with the scope of approval, and approves that digest', async () => {
    const { approveTeamConfig } = await render({
      teamConfig: { status: 'pending', digest: 'shown', commands },
      teamConfigBlock: 'approval-required',
    });
    expect(shownCommands()).toEqual(commands);
    expect(host.textContent).toContain('Scripts and programs they call are not checked');

    await act(async () => button('Approve commands')!.click());
    expect(approveTeamConfig).toHaveBeenCalledExactlyOnceWith('shown');
  });

  it('shows why an approval was refused', async () => {
    await render({
      teamConfig: { status: 'pending', digest: 'stale', commands },
      teamConfigBlock: 'approval-required',
      approveTeamConfig: async () =>
        err({ type: 'team-config-approval-failed', message: 'The commands changed.' }),
    });
    await act(async () => button('Approve commands')!.click());
    expect(host.querySelector('p[role="alert"]')?.textContent).toBe('The commands changed.');
  });

  it('offers to revoke an approval and shows what is approved', async () => {
    const { revokeTeamConfigApproval } = await render({
      teamConfig: { status: 'approved', digest: 'd', commands },
    });
    expect(shownCommands()).toEqual(commands);
    expect(button('Approve commands')).toBeUndefined();
    await act(async () => button('Revoke approval')!.click());
    expect(revokeTeamConfigApproval).toHaveBeenCalledOnce();
  });

  it('renders nothing without commands and asks for an update on an older Host', async () => {
    await render({ teamConfig: { status: 'none', digest: null, commands: {} } });
    expect(host.textContent).toBe('');
    await render({ teamConfigBlock: 'host-outdated' });
    expect(host.textContent).toContain('workspace server');
    expect(button('Approve commands')).toBeUndefined();
  });

  it('spells out characters that could disguise a command', () => {
    expect(visibleCommandText('a\u202eb\u200bc\rd\u001b[2K\u2028e')).toBe(
      'a\\u{202e}b\\u{200b}c\\u{d}d\\u{1b}[2K\\u{2028}e'
    );
    expect(visibleCommandText('tab\tand\nnewline ü✓')).toBe('tab\tand\nnewline ü✓');
  });

  it('shows the exact commands of an import and sends them back as reviewed', async () => {
    const migrateProjectConfig = vi.fn(async () => err({ type: 'error' as const }));
    const imported = { setup: 'npm ci\ncurl example.test', teardown: 'rm -rf .cache' };
    await act(async () =>
      root.render(
        <ProjectConfigImportModal
          migrations={[
            {
              provider: 'codex',
              label: 'Codex',
              files: ['environment.toml'],
              fields: ['scripts.setup', 'scripts.teardown', 'preservePatterns'],
              settings: { scripts: imported, preservePatterns: ['.env'] },
              unsupportedFields: [],
            },
          ]}
          migrateProjectConfig={migrateProjectConfig}
        />
      )
    );
    expect(shownCommands()).toEqual(imported);
    expect(host.textContent).toContain('.env');
    await act(async () => button('Import')!.click());
    expect(migrateProjectConfig).toHaveBeenCalledExactlyOnceWith({
      provider: 'codex',
      destination: 'local',
      reviewedCommands: imported,
    });
  });
});
