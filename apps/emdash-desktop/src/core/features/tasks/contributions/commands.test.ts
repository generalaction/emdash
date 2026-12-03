import { describe, expect, it } from 'vitest';
import { shouldIgnoreForOptions } from '@core/primitives/keybindings/browser/chord-from-event';
import { nextTaskCommand, previousTaskCommand } from './commands';

const keydown = { isComposing: false, repeat: false } as Parameters<
  typeof shouldIgnoreForOptions
>[0];

// 881a4084c8: the task-switching shortcuts did nothing while a text input (the
// chat composer, a search field) had focus.
describe('task switching keybindings', () => {
  it.each([nextTaskCommand, previousTaskCommand])(
    '$id fires from a focused text input',
    (command) => {
      const focus = {
        textInputFocused: true,
        editorFocused: false,
        terminalFocused: false,
        browserFocused: false,
      };
      expect(command.keybinding).toBeDefined();
      expect(
        shouldIgnoreForOptions(keydown, command.keybinding?.options, focus, { os: 'mac' } as never)
      ).toBe(false);
    }
  );
});
