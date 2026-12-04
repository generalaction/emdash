/**
 * @vitest-environment jsdom
 */
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { cleanup, fireEvent, render } from '@testing-library/react';
import fc from 'fast-check';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Switch } from '../switch';
import { Dialog } from './index';

// Law: Mod/Ctrl/Alt+Enter is the app-wide confirm hotkey, so inside a dialog it never also
// performs the focused control's own activation: the dialog swallows the browser default of a
// modified Enter, and a focused switch does not toggle on modified Enter or Space. Every other
// key press behaves exactly as on the unwrapped Base UI primitive.
//
// Guards c6c1890f4b, Enter part (Dialog and Switch): pressing Mod+Enter in a modal also
// activated the focused button and toggled the focused switch.
//
// Modified Space (the Switch guard's other half) is not covered here.

type KeyPress = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

const keyPress: fc.Arbitrary<KeyPress> = fc.record({
  key: fc.constantFrom('Enter', ' ', 'a'),
  metaKey: fc.boolean(),
  ctrlKey: fc.boolean(),
  altKey: fc.boolean(),
  shiftKey: fc.boolean(),
});

const isModified = (k: { metaKey: boolean; ctrlKey: boolean; altKey: boolean }) =>
  k.metaKey || k.ctrlKey || k.altKey;

function press(target: Element, init: KeyPress) {
  const prevented = !fireEvent.keyDown(target, init);
  fireEvent.keyUp(target, init);
  return prevented;
}

afterEach(cleanup);

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('modified Enter inside dialogs', () => {
  it('swallows the default of Mod/Ctrl/Alt+Enter on the focused dialog control only', () => {
    // Key presses on a plain button change no state, so both dialogs are mounted once.
    const ours = render(
      createElement(
        Dialog.Root,
        { open: true },
        createElement(Dialog.Content, null, createElement('button', { type: 'button' }, 'ours'))
      )
    );
    const raw = render(
      createElement(
        DialogPrimitive.Root,
        { open: true },
        createElement(
          DialogPrimitive.Portal,
          null,
          createElement(
            DialogPrimitive.Popup,
            null,
            createElement('button', { type: 'button' }, 'raw')
          )
        )
      )
    );
    const ourButton = ours.getByText('ours');
    const rawButton = raw.getByText('raw');
    fc.assert(
      fc.property(keyPress, (k) => {
        const oursPrevented = press(ourButton, k);
        const rawPrevented = press(rawButton, k);
        expect(oursPrevented).toBe(rawPrevented || (isModified(k) && k.key === 'Enter'));
      })
    );
  });

  it(
    'does not toggle a switch on modified Enter',
    () => {
      const notModifiedSpace = keyPress.filter((k) => !(isModified(k) && k.key === ' '));
      // Both switches stay mounted across runs; each press is judged by its own toggle count.
      const ourChange = vi.fn();
      const rawChange = vi.fn();
      const ours = render(
        createElement(Switch, { 'aria-label': 'ours', onCheckedChange: ourChange })
      );
      const raw = render(
        createElement(SwitchPrimitive.Root, { 'aria-label': 'raw', onCheckedChange: rawChange })
      );
      const ourEl = ours.container.querySelector('[data-slot="switch"]');
      const rawEl = raw.container.querySelector('[role="switch"]');
      if (!ourEl || !rawEl) throw new Error('switch not rendered');
      fc.assert(
        fc.property(fc.array(notModifiedSpace, { minLength: 1, maxLength: 4 }), (presses) => {
          for (const k of presses) {
            const ourBefore = ourChange.mock.calls.length;
            const rawBefore = rawChange.mock.calls.length;
            press(ourEl, k);
            press(rawEl, k);
            const ourToggles = ourChange.mock.calls.length - ourBefore;
            const rawToggles = rawChange.mock.calls.length - rawBefore;
            const guarded = isModified(k) && k.key === 'Enter';
            expect(ourToggles, JSON.stringify(k)).toBe(guarded ? 0 : rawToggles);
          }
        }),
        interrupt
      );
    },
    timeout
  );
});
