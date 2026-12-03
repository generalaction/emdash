// Law: for every valid chord written with any modifier alias, case or order, it parses,
// canonicalising is idempotent and order-insensitive, its parts recompose it, and its Electron
// accelerator carries the expected modifiers and key. No past bug is claimed.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { chord, chordParts, toElectronAccelerator } from './chord';
import { CODE_TO_US_CHAR, KEY_CODES } from './key-codes';

const MODIFIER_SPELLINGS: Readonly<Record<string, readonly string[]>> = {
  $mod: ['$mod', 'mod', 'Mod', 'MOD'],
  Control: ['Control', 'ctrl', 'Ctrl', 'control'],
  Alt: ['Alt', 'alt', 'option', 'Option'],
  Shift: ['Shift', 'shift', 'SHIFT'],
  Meta: ['Meta', 'meta', 'cmd', 'Command'],
};
const CANONICAL_ORDER = ['$mod', 'Control', 'Alt', 'Shift', 'Meta'];
const ACCELERATOR_MODIFIERS: Readonly<Record<string, string>> = {
  $mod: 'CmdOrCtrl',
  Control: 'Ctrl',
  Alt: 'Alt',
  Shift: 'Shift',
  Meta: 'Command',
};
const ACCELERATOR_KEY_NAMES: Readonly<Record<string, string>> = {
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};
const PRINTABLE = 'abcdefghijklmnopqrstuvwxyz0123456789,./;[]-=';

const keyArb = fc.oneof(
  fc.constantFrom(...PRINTABLE.split('')),
  fc.constantFrom(...KEY_CODES),
  fc.constantFrom(
    'Enter',
    'Escape',
    'Tab',
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'PageDown',
    'F5',
    'F12',
    'Backspace'
  )
);

/** The Electron key a canonical key token is expected to become. */
function acceleratorKey(key: string): string {
  if (key.length === 1) return key.toUpperCase();
  const named = ACCELERATOR_KEY_NAMES[key];
  if (named) return named;
  const char = (CODE_TO_US_CHAR as Readonly<Record<string, string>>)[key];
  return char ? char.toUpperCase() : key;
}

/**
 * A valid chord written the way an author or a settings file might: any alias, case and order.
 * Alt never pairs with a single printable character (that must be written as a code token).
 */
const sourceChordArb = fc
  .record({
    modifiers: fc.shuffledSubarray(CANONICAL_ORDER),
    spellings: fc.array(fc.nat(), { minLength: 5, maxLength: 5 }),
    key: keyArb,
    upper: fc.boolean(),
  })
  .map(({ modifiers: picked, spellings, key, upper }) => {
    const modifiers = key.length === 1 ? picked.filter((m) => m !== 'Alt') : picked;
    const written = modifiers.map((modifier, i) => {
      const options = MODIFIER_SPELLINGS[modifier];
      return options[spellings[i] % options.length];
    });
    const writtenKey = upper ? key.toUpperCase() : key;
    return { modifiers, key, source: [...written, writtenKey].join('+') };
  });

describe('chord laws', () => {
  it('for every valid chord written with any modifier alias, case or order, it parses, canonicalising is idempotent and order-insensitive, its parts recompose it, and its accelerator has the expected modifiers and key', () => {
    fc.assert(
      fc.property(sourceChordArb, ({ modifiers, key, source }) => {
        const canonical = chord(source);
        expect(chord(canonical)).toBe(canonical);
        const parts = chordParts(canonical);
        const ordered = CANONICAL_ORDER.filter((m) => modifiers.includes(m));
        expect(parts.modifiers).toEqual(ordered);
        expect([...parts.modifiers, parts.key].join('+')).toBe(canonical);
        // Same modifiers in canonical spelling and reverse order give the same chord.
        expect(chord([...[...parts.modifiers].reverse(), key].join('+'))).toBe(canonical);
        expect(toElectronAccelerator(canonical)).toBe(
          [...ordered.map((m) => ACCELERATOR_MODIFIERS[m]), acceleratorKey(key)].join('+')
        );
      })
    );
  });
});
