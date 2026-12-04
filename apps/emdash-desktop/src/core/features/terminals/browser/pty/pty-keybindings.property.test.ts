/**
 * Property: terminal shortcuts. Every key event resolves to at most one terminal command, the
 * documented shortcuts resolve to their commands, and every other chord resolves to none.
 *
 * The oracle is the documented table below, one row per platform and chord (not a re-derivation
 * of the helpers' conditions). For every batch of key events, each either a documented chord or
 * an arbitrary one (any key, any modifiers, keydown or keyup, composing or not), on every platform
 * and every selection state, the set of commands the helpers in `pty-keybindings.ts` report is
 * exactly the table's (copy needs a selection, or a recent one for Ctrl+Shift+C), and has at most
 * one element: no binding shadows another.
 *
 * Guards:
 *   71c2c9f903  (#1003) Ctrl+Shift+V did not paste on Linux
 *   85827df43a  (#2173) Ctrl+V on Windows sent a raw 0x16 instead of pasting
 *   bdd67c066a  (#2250) Ctrl+Shift+C did not copy a selection that had just been cleared
 *   f607f198ad  (#3214) macOS Option+arrows did not move by word or line
 * (The wiring of these helpers into xterm lives in use-pty.ts and is covered by its browser
 * tests, not by this property.)
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  getMacOptionArrowSequence,
  shouldCopySelectionFromTerminal,
  shouldHandleInterruptFromTerminal,
  shouldKillLineFromTerminal,
  shouldMapShiftEnterToCtrlJ,
  shouldPasteToTerminal,
  type KeyEventLike,
} from './pty-keybindings';

type Platform = 'mac' | 'linux' | 'win';
type Mods = { ctrl?: boolean; shift?: boolean; meta?: boolean; alt?: boolean };
type Row = {
  platforms: Platform[];
  key: string;
  mods: Mods;
  command: string;
  needs?: 'selection' | 'selection-or-recent';
};

const ALL: Platform[] = ['mac', 'linux', 'win'];
/** The documented terminal shortcuts. */
const TABLE: Row[] = [
  { platforms: ['win'], key: 'v', mods: { ctrl: true }, command: 'paste' },
  { platforms: ['win', 'linux'], key: 'v', mods: { ctrl: true, shift: true }, command: 'paste' },
  {
    platforms: ALL,
    key: 'c',
    mods: { ctrl: true, shift: true },
    command: 'copy',
    needs: 'selection-or-recent',
  },
  { platforms: ['mac'], key: 'c', mods: { meta: true }, command: 'copy', needs: 'selection' },
  {
    platforms: ['win', 'linux'],
    key: 'c',
    mods: { ctrl: true },
    command: 'copy',
    needs: 'selection',
  },
  { platforms: ['mac'], key: 'Backspace', mods: { meta: true }, command: 'kill-line' },
  { platforms: ['mac'], key: 'ArrowLeft', mods: { alt: true }, command: 'word-left' },
  { platforms: ['mac'], key: 'ArrowRight', mods: { alt: true }, command: 'word-right' },
  { platforms: ['mac'], key: 'ArrowUp', mods: { alt: true }, command: 'line-start' },
  { platforms: ['mac'], key: 'ArrowDown', mods: { alt: true }, command: 'line-end' },
  { platforms: ALL, key: 'Enter', mods: { shift: true }, command: 'newline' },
  { platforms: ALL, key: 'Escape', mods: {}, command: 'interrupt' },
  { platforms: ALL, key: 'Escape', mods: { shift: true }, command: 'interrupt' },
];
const ARROW_COMMANDS: Record<string, string> = {
  '\x1bb': 'word-left',
  '\x1bf': 'word-right',
  '\x01': 'line-start',
  '\x05': 'line-end',
};

type Case = { event: KeyEventLike; platform: Platform; selection: boolean; recent: boolean };

const flags = fc.record({ selection: fc.boolean(), recent: fc.boolean() });
const documented: fc.Arbitrary<Case> = fc
  .tuple(fc.constantFrom(...TABLE), fc.nat(), fc.boolean(), flags)
  .map(([row, pick, upper, { selection, recent }]) => ({
    platform: row.platforms[pick % row.platforms.length]!,
    selection,
    recent,
    event: {
      type: 'keydown',
      key: upper && row.key.length === 1 ? row.key.toUpperCase() : row.key,
      ctrlKey: !!row.mods.ctrl,
      shiftKey: !!row.mods.shift,
      metaKey: !!row.mods.meta,
      altKey: !!row.mods.alt,
      isComposing: false,
    },
  }));
const arbitrary: fc.Arbitrary<Case> = fc
  .record({
    type: fc.constantFrom('keydown', 'keyup'),
    key: fc.constantFrom(
      'v',
      'V',
      'c',
      'C',
      'x',
      'Backspace',
      'ArrowLeft',
      'ArrowUp',
      'Enter',
      'Escape',
      'Tab'
    ),
    ctrlKey: fc.boolean(),
    shiftKey: fc.boolean(),
    metaKey: fc.boolean(),
    altKey: fc.boolean(),
    isComposing: fc.boolean(),
  })
  .chain((event) =>
    fc
      .tuple(fc.constantFrom<Platform>(...ALL), flags)
      .map(([platform, { selection, recent }]) => ({ event, platform, selection, recent }))
  );

function expected(c: Case): string[] {
  const e = c.event;
  if (e.type !== 'keydown') return [];
  const out: string[] = [];
  for (const row of TABLE) {
    if (!row.platforms.includes(c.platform)) continue;
    if (row.key.toLowerCase() !== e.key.toLowerCase()) continue;
    const m = row.mods;
    if (!!m.ctrl !== !!e.ctrlKey || !!m.shift !== !!e.shiftKey) continue;
    if (!!m.meta !== !!e.metaKey || !!m.alt !== !!e.altKey) continue;
    // Option+arrows are not taken while an input method is composing.
    if (row.command.startsWith('word') || row.command.startsWith('line')) {
      if (e.isComposing) continue;
    }
    if (row.needs === 'selection' && !c.selection) continue;
    if (row.needs === 'selection-or-recent' && !c.selection && !c.recent) continue;
    out.push(row.command);
  }
  return out;
}

function actual(c: Case): string[] {
  const mac = c.platform === 'mac';
  const out: string[] = [];
  if (shouldPasteToTerminal(c.event, mac, c.platform === 'win')) out.push('paste');
  if (shouldCopySelectionFromTerminal(c.event, mac, c.selection, c.recent)) out.push('copy');
  if (shouldKillLineFromTerminal(c.event, mac)) out.push('kill-line');
  const arrow = getMacOptionArrowSequence(c.event, mac);
  if (arrow) out.push(ARROW_COMMANDS[arrow] ?? `unknown ${JSON.stringify(arrow)}`);
  if (shouldMapShiftEnterToCtrlJ(c.event)) out.push('newline');
  if (shouldHandleInterruptFromTerminal(c.event)) out.push('interrupt');
  return out;
}

describe('terminal keybindings (property)', () => {
  it('resolve every key event to the documented command, or to none, never two', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof({ weight: 3, arbitrary: documented }, { weight: 2, arbitrary: arbitrary }),
          {
            minLength: 1,
            maxLength: 12,
          }
        ),
        (cases) => {
          for (const c of cases) {
            const got = actual(c);
            const where = `${c.platform} ${JSON.stringify(c.event)} selection=${c.selection} recent=${c.recent}`;
            expect(got.length, `${where}: more than one command`).toBeLessThanOrEqual(1);
            expect(got, where).toEqual(expected(c));
          }
        }
      )
    );
  });
});
