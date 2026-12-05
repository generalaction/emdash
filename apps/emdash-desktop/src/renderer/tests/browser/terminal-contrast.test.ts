import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Imported statically so loading these module graphs happens while the file is collected,
// not inside a test where it counts against the per-test timeout.
import { createLoginTerminal } from '@core/features/settings/browser/agents-page/AgentSignInModal';
import {
  buildTheme,
  disposeAllPtys,
  FrontendPty,
  SHARED_TERMINAL_OPTIONS,
  TERMINAL_MINIMUM_CONTRAST_RATIO,
  XTERM_ANSI_CSS_VARS,
} from '@core/features/terminals/api/browser/pty/pty';

const DARK_BG = '#101010';
// xterm's default ANSI black when no ANSI palette CSS vars are set.
const XTERM_ANSI_BLACK = '#2e3436';

// Mirrors the generated light/dark ANSI palettes from packages/theme/src/__generated__/theme.css.
const LIGHT_PAPER_BG = '#fdfdfd';
const LIGHT_ANSI_PALETTE = {
  black: '#222122',
  red: '#a43a3b',
  green: '#027026',
  yellow: '#805000',
  blue: '#0d62ad',
  magenta: '#794ca5',
  cyan: '#006a76',
  white: '#656364',
  brightBlack: '#504f50',
  brightRed: '#d4353e',
  brightGreen: '#008511',
  brightYellow: '#9f6600',
  brightBlue: '#0070df',
  brightMagenta: '#9451d3',
  brightCyan: '#007e8b',
  brightWhite: '#737273',
} as const;

const DARK_PAPER_BG = '#191919';
const DARK_ANSI_PALETTE = {
  black: '#252525',
  red: '#f7575a',
  green: '#00a737',
  yellow: '#dd9200',
  blue: '#0392ff',
  magenta: '#b572f7',
  cyan: '#009fae',
  white: '#c5c3c3',
  brightBlack: '#9f9d9d',
  brightRed: '#ff9692',
  brightGreen: '#71cb7d',
  brightYellow: '#e3ab39',
  brightBlue: '#71bcff',
  brightMagenta: '#d2a4ff',
  brightCyan: '#00c7d8',
  brightWhite: '#eae9e9',
} as const;

type AnsiPalette = Record<keyof typeof XTERM_ANSI_CSS_VARS, string>;

function setAnsiThemeVars(
  bg: string,
  fg: string,
  palette: AnsiPalette,
  slot: 'xterm' | 'theme' = 'xterm'
): void {
  const root = document.documentElement.style;
  root.setProperty('--xterm-bg', bg);
  root.setProperty('--xterm-fg', fg);
  root.setProperty('--xterm-cursor', fg);
  root.setProperty('--xterm-cursor-accent', bg);
  for (const [key, [xtermVar, themeVar]] of Object.entries(XTERM_ANSI_CSS_VARS) as Array<
    [keyof typeof XTERM_ANSI_CSS_VARS, readonly [string, string]]
  >) {
    root.removeProperty(xtermVar);
    root.removeProperty(themeVar);
    root.setProperty(slot === 'xterm' ? xtermVar : themeVar, palette[key]);
  }
}

function clearAnsiThemeVars(): void {
  const root = document.documentElement.style;
  for (const [xtermVar, themeVar] of Object.values(XTERM_ANSI_CSS_VARS)) {
    root.removeProperty(xtermVar);
    root.removeProperty(themeVar);
  }
}

function rgbCssToHex(value: string): string {
  const [r, g, b] = parseCssColor(value);
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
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

// A generous deadline, well under the 15 s test timeout, so a regression fails here with a
// message naming the condition instead of hanging until the test times out. It bounds how
// long we wait, not how fast the code must be.
const WAIT_DEADLINE_MS = 10_000;

// Checks once per frame until `check()` holds or the deadline passes. The frame loop stops
// on both outcomes, so nothing keeps running on the shared page after the wait settles.
function waitUntil(what: string, check: () => boolean, lastSeen: () => unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = performance.now() + WAIT_DEADLINE_MS;
    const poll = () => {
      if (check()) {
        resolve();
      } else if (performance.now() >= deadline) {
        reject(
          new Error(
            `Timed out after ${WAIT_DEADLINE_MS} ms waiting for ${what}; last saw ${JSON.stringify(lastSeen())}`
          )
        );
      } else {
        requestAnimationFrame(poll);
      }
    };
    poll();
  });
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
    disposeAllPtys();
    clearAnsiThemeVars();
    document.querySelector('[data-terminal-host="true"]')?.remove();
    document.querySelector('[data-test-mount="true"]')?.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('constructs task terminals with the shared terminal options', async () => {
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
    const terminal = createLoginTerminal();
    try {
      expect(terminal.options).toMatchObject(SHARED_TERMINAL_OPTIONS);
    } finally {
      terminal.dispose();
    }
  });

  it('renders ANSI black on the dark background at the minimum contrast ratio', async () => {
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
    await waitUntil(
      'xterm to render the QUESTION cell',
      () => findCell() !== undefined,
      () => Array.from(rows?.querySelectorAll('span') ?? [], (span) => span.textContent)
    );
    expect(findCell()).toBeDefined();

    const rendered = getComputedStyle(findCell()!).color;
    expect(contrastRatio(rendered, DARK_BG)).toBeGreaterThanOrEqual(
      TERMINAL_MINIMUM_CONTRAST_RATIO
    );
  });

  it('passes all 16 ANSI colours to xterm for both FrontendPty and login terminals', async () => {
    setAnsiThemeVars(LIGHT_PAPER_BG, '#222122', LIGHT_ANSI_PALETTE, 'xterm');

    const pty = new FrontendPty(
      'ansi-light-session',
      undefined,
      undefined,
      undefined,
      noopConnector()
    );
    expect(pty.terminal.options.theme).toMatchObject(LIGHT_ANSI_PALETTE);

    const loginTerminal = createLoginTerminal();
    try {
      expect(loginTerminal.options.theme).toMatchObject(LIGHT_ANSI_PALETTE);
    } finally {
      loginTerminal.dispose();
    }

    // Switching to dark theme (via --em-terminal-* fallback) updates all 16 ANSI colours.
    setAnsiThemeVars(DARK_PAPER_BG, '#eae9e9', DARK_ANSI_PALETTE, 'theme');
    pty.refreshTheme();
    expect(pty.terminal.options.theme).toMatchObject(DARK_ANSI_PALETTE);
    expect(buildTheme()).toMatchObject(DARK_ANSI_PALETTE);
  });

  it('renders theme ANSI colours verbatim without minimumContrastRatio distortion and still rescues 24-bit output', async () => {
    setAnsiThemeVars(LIGHT_PAPER_BG, '#222122', LIGHT_ANSI_PALETTE, 'xterm');
    const lightPty = new FrontendPty(
      'ansi-light-render',
      undefined,
      undefined,
      undefined,
      noopConnector()
    );
    lightPty.mount(createVisibleContainer());

    await new Promise<void>((resolve) =>
      lightPty.terminal.write(
        '\x1b[33mYELLOW\x1b[0m \x1b[37mWHITE\x1b[0m \x1b[97mBRIGHT\x1b[0m',
        resolve
      )
    );
    const lightRows = lightPty.ownedContainer.querySelector('.xterm-rows');
    const findLightCell = (text: string) =>
      Array.from(lightRows?.querySelectorAll('span') ?? []).find(
        (span) => span.textContent === text
      );

    await waitUntil(
      'xterm to render light ANSI cells',
      () =>
        findLightCell('YELLOW') !== undefined &&
        findLightCell('WHITE') !== undefined &&
        findLightCell('BRIGHT') !== undefined,
      () => Array.from(lightRows?.querySelectorAll('span') ?? [], (span) => span.textContent)
    );

    expect(rgbCssToHex(getComputedStyle(findLightCell('YELLOW')!).color)).toBe(
      LIGHT_ANSI_PALETTE.yellow
    );
    expect(rgbCssToHex(getComputedStyle(findLightCell('WHITE')!).color)).toBe(
      LIGHT_ANSI_PALETTE.white
    );
    expect(rgbCssToHex(getComputedStyle(findLightCell('BRIGHT')!).color)).toBe(
      LIGHT_ANSI_PALETTE.brightWhite
    );

    // Dark theme: white-on-black block art (e.g. QR codes, which minimumContrastRatio
    // skips) keeps strong contrast, ANSI black text on the default dark background is
    // still lifted by minimumContrastRatio, and low-contrast 24-bit output is rescued.
    setAnsiThemeVars(DARK_PAPER_BG, '#eae9e9', DARK_ANSI_PALETTE, 'xterm');
    lightPty.refreshTheme();
    await new Promise<void>((resolve) =>
      lightPty.terminal.write(
        '\r\n\x1b[30mDARKBLK\x1b[0m \x1b[37;40m█\x1b[0m \x1b[38;2;32;32;32mTRUECOLOR\x1b[0m',
        resolve
      )
    );

    await waitUntil(
      'xterm to render dark ANSI, block art, and 24-bit cells',
      () =>
        findLightCell('DARKBLK') !== undefined &&
        findLightCell('█') !== undefined &&
        findLightCell('TRUECOLOR') !== undefined,
      () => Array.from(lightRows?.querySelectorAll('span') ?? [], (span) => span.textContent)
    );

    const darkBlackColor = getComputedStyle(findLightCell('DARKBLK')!).color;
    expect(contrastRatio(darkBlackColor, DARK_PAPER_BG)).toBeGreaterThanOrEqual(
      TERMINAL_MINIMUM_CONTRAST_RATIO
    );

    const blockStyle = getComputedStyle(findLightCell('█')!);
    expect(rgbCssToHex(blockStyle.color)).toBe(DARK_ANSI_PALETTE.white);
    expect(rgbCssToHex(blockStyle.backgroundColor)).toBe(DARK_ANSI_PALETTE.black);
    expect(contrastRatio(blockStyle.color, blockStyle.backgroundColor)).toBeGreaterThanOrEqual(7.0);

    const trueColorRendered = getComputedStyle(findLightCell('TRUECOLOR')!).color;
    expect(rgbCssToHex(trueColorRendered)).not.toBe('#202020');
    expect(contrastRatio(trueColorRendered, DARK_PAPER_BG)).toBeGreaterThanOrEqual(
      TERMINAL_MINIMUM_CONTRAST_RATIO
    );
  });
});
