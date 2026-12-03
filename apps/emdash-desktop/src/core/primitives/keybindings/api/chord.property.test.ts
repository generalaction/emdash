// Law: for every valid chord written with any modifier alias, case or order, canonicalising is
// idempotent and order-insensitive, its parts recompose it, and it converts to an Electron
// accelerator. No past bug is claimed.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chord, chordParts, isValidChord, toElectronAccelerator } from './chord';
import { KEY_CODES } from './key-codes';

const MODIFIER_SPELLINGS: Readonly<Record<string, readonly string[]>> = {
  $mod: ['$mod', 'mod', 'Mod', 'MOD'],
  Control: ['Control', 'ctrl', 'Ctrl', 'control'],
  Alt: ['Alt', 'alt', 'option', 'Option'],
  Shift: ['Shift', 'shift', 'SHIFT'],
  Meta: ['Meta', 'meta', 'cmd', 'Command'],
};
const CANONICAL_ORDER = ['$mod', 'Control', 'Alt', 'Shift', 'Meta'];

const keyArb = fc.oneof(
  fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789,./;[]-='.split('')),
  fc.constantFrom(...KEY_CODES),
  fc.constantFrom('Enter', 'Escape', 'Tab', 'ArrowUp', 'PageDown', 'F5', 'F12', 'Backspace')
);

/** A chord written the way an author or a settings file might: any alias, case and order. */
const sourceChordArb = fc
  .record({
    modifiers: fc.shuffledSubarray(CANONICAL_ORDER),
    spellings: fc.array(fc.nat(), { minLength: 5, maxLength: 5 }),
    key: keyArb,
    upper: fc.boolean(),
  })
  .map(({ modifiers, spellings, key, upper }) => {
    const written = modifiers.map((modifier, i) => {
      const options = MODIFIER_SPELLINGS[modifier];
      return options[spellings[i] % options.length];
    });
    const writtenKey = upper ? key.toUpperCase() : key;
    return { modifiers, key, source: [...written, writtenKey].join('+') };
  });

describe('chord laws', () => {
  it('for every valid chord written with any modifier alias, case or order, canonicalising is idempotent and order-insensitive, and its parts recompose it', () => {
    fc.assert(
      fc.property(sourceChordArb, ({ modifiers, key, source }) => {
        fc.pre(isValidChord(source));
        const canonical = chord(source);
        expect(chord(canonical)).toBe(canonical);
        const parts = chordParts(canonical);
        expect(parts.modifiers).toEqual(CANONICAL_ORDER.filter((m) => modifiers.includes(m)));
        expect([...parts.modifiers, parts.key].join('+')).toBe(canonical);
        // Same modifiers in canonical spelling and reverse order give the same chord.
        expect(chord([...[...parts.modifiers].reverse(), key].join('+'))).toBe(canonical);
        expect(() => toElectronAccelerator(canonical)).not.toThrow();
      })
    );
  });
});
