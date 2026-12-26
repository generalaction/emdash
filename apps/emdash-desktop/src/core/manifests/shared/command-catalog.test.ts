import { describe, expect, it } from 'vitest';
import { COMMAND_CATALOG } from './command-catalog';

describe('COMMAND_CATALOG', () => {
  it('allows undefined input for every keybinding-invocable command', () => {
    for (const command of COMMAND_CATALOG.defs) {
      if (!command.keybinding) continue;
      expect(command.input.safeParse(undefined).success, command.id).toBe(true);
    }
  });
});
