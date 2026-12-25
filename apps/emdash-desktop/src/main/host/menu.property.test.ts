/**
 * Property: on every platform the application menu offers each command once, binds every
 * shortcut to one item only, and makes Ctrl/Cmd+= zoom in.
 *
 * The domain is finite (darwin, win32, linux), so every platform is checked: the real
 * `setupApplicationMenu` is run with `process.platform` set and the template handed to
 * `Menu.buildFromTemplate` is inspected. The mock does not resolve roles, so the test fills in
 * what Electron would: a role item without its own label or accelerator gets Electron's default,
 * and `windowMenu` is expanded into its default submenu for that platform.
 *
 * Laws, for every platform:
 *  - every labelled, visible item (after resolving roles to their names) appears once in
 *    the whole menu — in particular "Check for Updates…" exactly once;
 *  - no shortcut is used by two items, comparing shortcuts after resolving `CmdOrCtrl` for the
 *    platform (role defaults count, and hidden aliases count because they still fire);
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
vi.mock('@core/features/workbench/node/event-host', () => ({
  desktopHostEvents: { emit: vi.fn() },
}));
vi.mock('@main/lib/telemetry', () => ({ telemetryService: { getInstanceId: () => 'id' } }));

type Item = {
  label?: string;
  role?: string;
  accelerator?: string;
  visible?: boolean;
  submenu?: Item[];
  type?: string;
};

/**
 * Electron's default label and accelerator for each role the menu uses, copied by hand from
 * Electron 45's role table (`shell/browser/api/electron_api_menu_roles.cc`), keyed by the
 * lower-cased role name as Electron looks it up. `windowMenu` is a submenu role, expanded by
 * `windowMenuDefaults`.
 */
function roleDefaults(
  platform: NodeJS.Platform
): Record<string, { label: string; accelerator?: string }> {
  const mac = platform === 'darwin';
  return {
    undo: { label: 'Undo', accelerator: 'CommandOrControl+Z' },
    redo: {
      label: 'Redo',
      accelerator: platform === 'win32' ? 'Control+Y' : 'Shift+CommandOrControl+Z',
    },
    cut: { label: 'Cut', accelerator: 'CommandOrControl+X' },
    copy: { label: 'Copy', accelerator: 'CommandOrControl+C' },
    paste: { label: 'Paste', accelerator: 'CommandOrControl+V' },
    pasteandmatchstyle: {
      label: 'Paste and Match Style',
      accelerator: mac ? 'Cmd+Option+Shift+V' : 'Shift+CommandOrControl+V',
    },
    delete: { label: 'Delete' },
    selectall: { label: 'Select All', accelerator: 'CommandOrControl+A' },
    reload: { label: 'Reload', accelerator: 'CmdOrCtrl+R' },
    forcereload: { label: 'Force Reload', accelerator: 'Shift+CmdOrCtrl+R' },
    toggledevtools: {
      label: 'Toggle Developer Tools',
      accelerator: mac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
    },
    resetzoom: { label: 'Actual Size', accelerator: 'CommandOrControl+0' },
    zoomin: { label: 'Zoom In', accelerator: 'CommandOrControl+Plus' },
    zoomout: { label: 'Zoom Out', accelerator: 'CommandOrControl+-' },
    togglefullscreen: {
      label: 'Toggle Full Screen',
      accelerator: mac ? 'Control+Command+F' : 'F11',
    },
    services: { label: 'Services' },
    hide: { label: 'Hide Emdash', accelerator: 'Command+H' },
    hideothers: { label: 'Hide Others', accelerator: 'Command+Alt+H' },
    unhide: { label: 'Show All' },
    help: { label: 'Help' },
    minimize: { label: 'Minimize', accelerator: 'CommandOrControl+M' },
    zoom: { label: 'Zoom' },
    front: { label: 'Bring All to Front' },
    close: { label: mac ? 'Close Window' : 'Close', accelerator: 'CommandOrControl+W' },
  };
}

/** Electron's default `windowMenu` submenu: minimize, zoom, then front (macOS) or close. */
function windowMenuDefaults(platform: NodeJS.Platform): Item[] {
  return platform === 'darwin'
    ? [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }]
    : [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }];
}

/** Fills in what Electron supplies for a role item: its label, accelerator and submenu. */
function resolveRole(item: Item, platform: NodeJS.Platform): Item {
  if (!item.role) return item;
  const role = item.role.toLowerCase();
  if (role === 'windowmenu' && !item.submenu) {
    return { label: 'Window', ...item, submenu: windowMenuDefaults(platform) };
  }
  const defaults = roleDefaults(platform)[role];
  if (!defaults) throw new Error(`no Electron default recorded for role ${item.role}`);
  return { ...defaults, ...item };
}

function walk(items: Item[], platform: NodeJS.Platform, out: Item[] = []): Item[] {
  for (const raw of items) {
    const item = resolveRole(raw, platform);
    out.push(item);
    if (Array.isArray(item.submenu)) walk(item.submenu, platform, out);
  }
  return out;
}

/** One spelling per shortcut: `CmdOrCtrl` resolved for the platform, modifiers sorted. */
function normalizeAccelerator(accelerator: string, platform: NodeJS.Platform): string {
  const mac = platform === 'darwin';
  const parts = accelerator.split('+');
  const key = parts.pop()!.toLowerCase();
  const modifiers = parts.map((part) => {
    switch (part.toLowerCase()) {
      case 'commandorcontrol':
      case 'cmdorctrl':
        return mac ? 'cmd' : 'ctrl';
      case 'command':
      case 'cmd':
        return 'cmd';
      case 'control':
      case 'ctrl':
        return 'ctrl';
      case 'option':
      case 'alt':
        return 'alt';
      default:
        return part.toLowerCase();
    }
  });
  return [...modifiers.sort(), key].join('+');
}

async function menuFor(platform: NodeJS.Platform): Promise<Item[]> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    vi.resetModules();
    const { setupApplicationMenu } = await import('./menu');
    setupApplicationMenu();
    return walk(built.template as Item[], platform);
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

      const accelerators = items
        .filter((i) => i.accelerator)
        .map((i) => normalizeAccelerator(i.accelerator!, platform));
      const duplicateAccelerators = accelerators.filter(
        (a, index) => accelerators.indexOf(a) !== index
      );
      expect(duplicateAccelerators).toEqual([]);

      expect(items.some((i) => i.role === 'zoomIn' && i.accelerator === 'CmdOrCtrl+=')).toBe(true);
    }
  );
});
