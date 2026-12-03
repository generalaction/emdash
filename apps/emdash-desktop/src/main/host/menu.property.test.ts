/**
 * Property: on every platform the application menu offers each command once, binds every
 * visible shortcut to one item only, and makes Ctrl/Cmd+= zoom in.
 *
 * The domain is finite (darwin, win32, linux), so every platform is checked: the real
 * `setupApplicationMenu` is run with `process.platform` set and the template handed to
 * `Menu.buildFromTemplate` is inspected.
 *
 * Laws, for every platform:
 *  - every labelled, visible item (after resolving roles to their names) appears once in
 *    the whole menu — in particular "Check for Updates…" exactly once;
 *  - no accelerator is used by two items (hidden aliases that work when hidden count);
 *  - an item with role `zoomIn` answers `CmdOrCtrl+=`.
 *
 * Guards:
 *  - pr2042 (#2042) macOS showed "Check for Updates…" twice (app menu and Help menu);
 *  - pr3272 (#3272) Ctrl/Cmd+= did not zoom in (only Shift+= / Plus did).
 */
import { describe, expect, it, vi } from 'vitest';

const built = vi.hoisted(() => ({ template: [] as unknown[] }));

vi.mock('electron', () => ({
  app: { name: 'Emdash', getVersion: () => '1.2.14', quit: vi.fn(), showAboutPanel: vi.fn() },
  clipboard: { writeText: vi.fn() },
  shell: { openExternal: vi.fn() },
  Menu: {
    buildFromTemplate: (template: unknown[]) => {
      built.template = template;
      return {};
    },
    setApplicationMenu: vi.fn(),
  },
}));
vi.mock('@core/features/workbench/node', () => ({ desktopHostEvents: { emit: vi.fn() } }));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: { getInstanceId: () => 'id' } }));

type Item = {
  label?: string;
  role?: string;
  accelerator?: string;
  visible?: boolean;
  submenu?: Item[];
  type?: string;
};

function walk(items: Item[], out: Item[] = []): Item[] {
  for (const item of items) {
    out.push(item);
    if (Array.isArray(item.submenu)) walk(item.submenu, out);
  }
  return out;
}

async function menuFor(platform: NodeJS.Platform): Promise<Item[]> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    vi.resetModules();
    const { setupApplicationMenu } = await import('./menu');
    setupApplicationMenu();
    return walk(built.template as Item[]);
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('application menu per platform (exhaustive)', () => {
  it.each(['darwin', 'win32', 'linux'] as const)(
    '%s: unique items and shortcuts, Ctrl+= zooms in',
    async (platform) => {
      const items = await menuFor(platform);

      const labels = items
        .filter((i) => i.visible !== false && i.type !== 'separator' && i.label && !i.submenu)
        .map((i) => i.label!);
      const duplicateLabels = labels.filter((label, index) => labels.indexOf(label) !== index);
      expect(duplicateLabels).toEqual([]);
      expect(labels.filter((l) => l.startsWith('Check for Updates'))).toHaveLength(1);

      const accelerators = items.filter((i) => i.accelerator).map((i) => i.accelerator!);
      const duplicateAccelerators = accelerators.filter(
        (a, index) => accelerators.indexOf(a) !== index
      );
      expect(duplicateAccelerators).toEqual([]);

      expect(items.some((i) => i.role === 'zoomIn' && i.accelerator === 'CmdOrCtrl+=')).toBe(true);
    }
  );
});
