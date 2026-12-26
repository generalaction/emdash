import '@emdash/ui/style.css';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page, userEvent } from 'vitest/browser';
import TerminalSettingsCard from './TerminalSettingsCard';

const update = vi.hoisted(() => vi.fn());

vi.mock('@core/features/settings/api/browser/use-app-settings-key', () => ({
  useAppSettingsKey: () => ({
    value: { fontSize: 13, defaultShell: 'zsh' },
    update,
    isLoading: false,
    isSaving: false,
  }),
}));
vi.mock('@core/features/settings/browser/use-installed-fonts', () => ({
  useInstalledFonts: () => ({ fonts: [], isLoading: false }),
}));
vi.mock('@core/features/terminals/api/browser/use-terminal-shell-availability', () => ({
  DEFAULT_TERMINAL_SHELL_AVAILABILITY: [],
  useTerminalShellAvailability: () => ({
    data: [
      { id: 'zsh', label: 'Z shell', isSystemDefault: false, available: true },
      { id: 'bash', label: 'Bash', isSystemDefault: false, available: true },
    ],
  }),
}));
vi.mock('@core/primitives/keybindings/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@core/primitives/keybindings/api')>()),
  detectPlatformContext: () => ({ os: 'mac' }),
}));

const EVENTS = [
  'terminal-font-changed',
  'terminal-auto-copy-changed',
  'terminal-mac-option-is-meta-changed',
];
const dispatched: unknown[] = [];
const record = (event: Event) => dispatched.push([event.type, (event as CustomEvent).detail]);

beforeEach(() => {
  update.mockReset();
  dispatched.length = 0;
  for (const name of EVENTS) window.addEventListener(name, record);
});

afterEach(async () => {
  for (const name of EVENTS) window.removeEventListener(name, record);
  await cleanup();
});

it('saves each terminal setting and tells open terminals about it', async () => {
  await render(<TerminalSettingsCard />);

  await page.getByRole('button', { name: 'Increase terminal font size' }).click();
  await page.getByRole('switch', { name: 'Auto-copy selected text' }).click();
  await page.getByRole('switch', { name: 'Use Option as Meta key' }).click();
  await page.getByText('Default (Menlo)').click();
  await page.getByPlaceholder('Search custom font').fill(' Hack ');
  await userEvent.keyboard('{Enter}');

  const saved = [
    { fontSize: 14 },
    { autoCopyOnSelection: true },
    { macOptionIsMeta: true },
    { fontFamily: 'Hack' },
  ];
  await expect.poll(() => update.mock.calls.map(([partial]) => partial)).toEqual(saved);
  expect(dispatched).toEqual([
    ['terminal-font-changed', saved[0]],
    ['terminal-auto-copy-changed', saved[1]],
    ['terminal-mac-option-is-meta-changed', saved[2]],
    ['terminal-font-changed', saved[3]],
  ]);
});

it('shows the selected shell and saves another one', async () => {
  await render(<TerminalSettingsCard />);

  await page.getByRole('combobox').filter({ hasText: 'Z shell' }).click();
  await page.getByRole('option', { name: 'Bash' }).click();

  await expect.poll(() => update.mock.calls).toEqual([[{ defaultShell: 'bash' }]]);
});
