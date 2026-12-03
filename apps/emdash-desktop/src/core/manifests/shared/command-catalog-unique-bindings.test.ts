// Every default key press resolves to at most one command per scope, on every platform (the
// existing check in command-catalog.test.ts only looks at linux). The domain is small and finite,
// so this loops over every scope x platform pair instead of sampling them.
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
const PLATFORMS = ['mac', 'windows', 'linux'] as const;

/** The key press a chord matches under the US layout (code tokens translate to characters). */
function pressOf(value: Chord): string {
  return translateCodeChord(value, CODE_TO_US_CHAR) ?? value;
}

describe('command catalog unique bindings', () => {
  it('for every scope and platform, each default key press resolves to at most one command, and every keybinding command is one the catalog dispatches', () => {
    expect(SCOPE_CATALOG.length).toBeGreaterThan(0);
    for (const scope of SCOPE_CATALOG) {
      for (const os of PLATFORMS) {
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
    }
  });
});
