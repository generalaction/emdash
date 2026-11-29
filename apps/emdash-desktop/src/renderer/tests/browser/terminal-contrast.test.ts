import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DARK_BG = '#101010';
// xterm's default ANSI black, which the app theme leaves unchanged.
const XTERM_ANSI_BLACK = '#2e3436';

async function getPtyModule() {
  return import('@core/features/terminals/api/browser/pty/pty');
}

function noopConnector() {
  return {
    connect: () => () => {},
  };
}

function createVisibleContainer(): HTMLDivElement {
  const container = document.createElement('div');
  container.setAttribute('data-test-mount', 'true');
  Object.assign(container.style, {
    position: 'fixed',
    top: '0px',
    left: '0px',
    width: '900px',
    height: '500px',
  });
  document.body.appendChild(container);
  return container;
}

async function until(check: () => boolean, timeoutMs = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

function parseCssColor(value: string): [number, number, number] {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(value);
  if (hex)
    return [hex[1], hex[2], hex[3]].map((part) => parseInt(part, 16)) as [number, number, number];
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(value);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  throw new Error(`Unparseable colour: ${value}`);
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(parseCssColor(a));
  const lb = relativeLuminance(parseCssColor(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('terminal minimum contrast', () => {
  beforeEach(() => {
    vi.stubGlobal('electronAPI', {
      eventOn: vi.fn(() => () => {}),
      eventSend: vi.fn(),
      invoke: vi.fn(() => Promise.resolve({ success: true, data: null })),
    });

    document.documentElement.style.setProperty('--xterm-bg', DARK_BG);
    document.documentElement.style.setProperty('--xterm-fg', '#f0f0f0');
    document.documentElement.style.setProperty('--xterm-cursor', '#f0f0f0');
    document.documentElement.style.setProperty('--xterm-cursor-accent', DARK_BG);
    document.documentElement.style.setProperty('--xterm-selection-bg', '#335577');
    document.documentElement.style.setProperty('--xterm-selection-fg', '#ffffff');
  });

  afterEach(async () => {
    const { disposeAllPtys } = await getPtyModule();
    disposeAllPtys();
    document.querySelector('[data-terminal-host="true"]')?.remove();
    document.querySelector('[data-test-mount="true"]')?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('constructs task terminals with the shared terminal options', async () => {
    const { FrontendPty, SHARED_TERMINAL_OPTIONS, TERMINAL_MINIMUM_CONTRAST_RATIO } =
      await getPtyModule();
    const pty = new FrontendPty(
      'contrast-session',
      undefined,
      undefined,
      undefined,
      noopConnector()
    );

    expect(TERMINAL_MINIMUM_CONTRAST_RATIO).toBe(4.5);
    expect(pty.terminal.options).toMatchObject(SHARED_TERMINAL_OPTIONS);
  });

  it('constructs the agent sign-in terminal with the shared terminal options', async () => {
    const { SHARED_TERMINAL_OPTIONS } = await getPtyModule();
    const { createLoginTerminal } =
      await import('@core/features/settings/browser/agents-page/AgentSignInModal');
    const terminal = createLoginTerminal();
    try {
      expect(terminal.options).toMatchObject(SHARED_TERMINAL_OPTIONS);
    } finally {
      terminal.dispose();
    }
  });

  it('renders ANSI black on the dark background at the minimum contrast ratio', async () => {
    const { FrontendPty, TERMINAL_MINIMUM_CONTRAST_RATIO } = await getPtyModule();
    const pty = new FrontendPty(
      'contrast-session',
      undefined,
      undefined,
      undefined,
      noopConnector()
    );
    pty.mount(createVisibleContainer());

    // Precondition: without the floor, xterm's ANSI black is nearly invisible here.
    expect(contrastRatio(XTERM_ANSI_BLACK, DARK_BG)).toBeLessThan(2);

    await new Promise<void>((resolve) => pty.terminal.write('\x1b[30mQUESTION\x1b[0m', resolve));
    const rows = pty.ownedContainer.querySelector('.xterm-rows');
    const findCell = () =>
      Array.from(rows?.querySelectorAll('span') ?? []).find(
        (span) => span.textContent === 'QUESTION'
      );
    expect(await until(() => findCell() !== undefined)).toBe(true);

    const rendered = getComputedStyle(findCell()!).color;
    expect(contrastRatio(rendered, DARK_BG)).toBeGreaterThanOrEqual(
      TERMINAL_MINIMUM_CONTRAST_RATIO
    );
  });
});
