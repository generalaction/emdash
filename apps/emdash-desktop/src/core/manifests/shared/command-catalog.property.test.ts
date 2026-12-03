// Guards (law only; the original binder code was deleted, see report):
// 593cb50ba2,c41119eb71 (#2272) avoid duplicate shortcut handling
// 96bd2f441a (#2295) remove invalid tab shortcut metadata
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CODE_TO_US_CHAR,
  resolveEffectiveChord,
  translateCodeChord,
  type Chord,
} from '@core/primitives/keybindings/api';
import { SCOPE_CATALOG } from '../browser/scope-catalog';
import { COMMAND_CATALOG } from './command-catalog';

const catalogCommands = new Set(COMMAND_CATALOG.defs);

/** The key press a chord matches under the US layout (code tokens translate to characters). */
function pressOf(value: Chord): string {
  return translateCodeChord(value, CODE_TO_US_CHAR) ?? value;
}

describe('command catalog keybinding laws', () => {
  it('for every scope and platform, each default key press resolves to at most one command, and every keybinding command is one the catalog dispatches', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SCOPE_CATALOG.keys()),
        fc.constantFrom('mac' as const, 'windows' as const, 'linux' as const),
        (scopeIndex, os) => {
          const scope = SCOPE_CATALOG[scopeIndex];
          const commandsByPress = new Map<string, string[]>();
          for (const command of scope.commands) {
            if (!command.keybinding) continue;
            expect(catalogCommands.has(command), command.id).toBe(true);
            const effective = resolveEffectiveChord(command.keybinding, {}, { os });
            if (!effective) continue;
            const press = pressOf(effective);
            commandsByPress.set(press, [...(commandsByPress.get(press) ?? []), command.id]);
          }
          const duplicates = [...commandsByPress].filter(([, ids]) => ids.length > 1);
          expect(duplicates, `${scope.id} on ${os}`).toEqual([]);
        }
      )
    );
  });
});
