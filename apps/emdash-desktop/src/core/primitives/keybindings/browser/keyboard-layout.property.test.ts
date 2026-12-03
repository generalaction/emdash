// Law: for every set of modifiers given in any order, a shortcut's display label lists them in
// the platform's fixed order (mac ⌃ ⌥ ⌘ ⇧, as in macOS menus; elsewhere Ctrl, Alt, Shift, then
// Meta/Win) followed by the key, so the same shortcut always reads the same everywhere.
//
// Guards:
// - 8df0408c09 mac shortcuts showed modifiers in the wrong order (⇧⌘K instead of ⌘⇧K)
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { code, type Modifier } from '../api/chord';
import { KeyboardLayoutService } from './keyboard-layout';

const service = new KeyboardLayoutService(undefined);

const ORDER = {
  mac: {
    modifiers: ['Control', 'Alt', 'Mod', 'Shift'] as Modifier[],
    labels: ['⌃', '⌥', '⌘', '⇧'],
  },
  linux: {
    modifiers: ['Mod', 'Alt', 'Shift', 'Meta'] as Modifier[],
    labels: ['Ctrl', 'Alt', 'Shift', 'Meta'],
  },
  windows: {
    modifiers: ['Mod', 'Alt', 'Shift', 'Meta'] as Modifier[],
    labels: ['Ctrl', 'Alt', 'Shift', 'Win'],
  },
} as const;

describe('KeyboardLayoutService.displayLabel (property)', () => {
  it('for every platform and every subset of modifiers in any order, labels follow the platform order', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('mac' as const, 'linux' as const, 'windows' as const),
        fc
          .subarray([0, 1, 2, 3], { minLength: 1 })
          .chain((picked) =>
            fc.shuffledSubarray(picked, { minLength: picked.length, maxLength: picked.length })
          ),
        fc.constantFrom('KeyK' as const, 'Digit1' as const, 'Enter' as const),
        (os, shuffled, key) => {
          const { modifiers, labels } = ORDER[os];
          const label = service.displayLabel(
            code(
              shuffled.map((index) => modifiers[index]!),
              key
            ),
            { os }
          );
          const expected = [...shuffled].sort((a, b) => a - b).map((index) => labels[index]!);
          expect(label.slice(0, -1)).toEqual(expected);
        }
      )
    );
  });
});
