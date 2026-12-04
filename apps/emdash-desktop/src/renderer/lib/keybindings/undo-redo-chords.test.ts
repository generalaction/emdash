/**
 * Undo and redo keys belong to the focused text field on every platform: no command in the
 * catalog may take the platform's undo or redo chord while a text field (an input, a text area or
 * the prompt editor) has focus.
 *
 * Guards: #3663, Zen Mode's default Control+Z fired in text fields, so Ctrl+Z never reached the
 * prompt box or an input on Windows and Linux.
 */
import { describe, expect, it } from 'vitest';
import { COMMAND_CATALOG } from '@core/manifests/shared/command-catalog';
import {
  resolveEffectiveChord,
  toElectronAccelerator,
  type PlatformContext,
} from '@core/primitives/keybindings/api';
import { shouldIgnoreForOptions } from '@core/primitives/keybindings/browser';

const UNDO_REDO: Record<PlatformContext['os'], string[]> = {
  mac: ['Command+Z', 'Command+Shift+Z'],
  windows: ['Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z'],
  linux: ['Ctrl+Z', 'Ctrl+Y', 'Ctrl+Shift+Z'],
};

/** An accelerator spelled with the platform's modifier names, its parts sorted. */
function normalized(accelerator: string, os: PlatformContext['os']): string {
  return accelerator
    .split('+')
    .map((part) => (part === 'CmdOrCtrl' ? (os === 'mac' ? 'Command' : 'Ctrl') : part))
    .map((part) => (part.length === 1 ? part.toUpperCase() : part))
    .sort()
    .join('+');
}

describe('undo and redo chords in text fields', () => {
  for (const os of ['mac', 'windows', 'linux'] as const) {
    it(`no command takes undo or redo from a focused text field on ${os}`, () => {
      const context: PlatformContext = { os };
      const reserved = new Set(UNDO_REDO[os].map((a) => normalized(a, os)));
      const taken: string[] = [];
      for (const command of COMMAND_CATALOG.defs) {
        if (!command.keybinding) continue;
        const chord = resolveEffectiveChord(command.keybinding, {}, context);
        if (!chord || !reserved.has(normalized(toElectronAccelerator(chord), os))) continue;
        const ignored = shouldIgnoreForOptions(
          {
            key: 'z',
            code: 'KeyZ',
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            shiftKey: false,
            repeat: false,
            isComposing: false,
          },
          command.keybinding.options,
          {
            textInputFocused: true,
            editorFocused: false,
            terminalFocused: false,
            browserFocused: false,
          },
          context
        );
        if (!ignored) taken.push(`${command.id} (${toElectronAccelerator(chord)})`);
      }
      expect(taken).toEqual([]);
    });
  }
});
