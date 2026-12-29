/**
 * @vitest-environment jsdom
 */
// Law: over any sequence of key presses and clicks on a switch, each unmodified Space, unmodified
// Enter or click toggles it exactly once, and Mod/Ctrl/Alt+Space and +Enter never do, whichever key
// is released first, whether the key repeats, and whether focus leaves before the release.
//
// Guards the keyup half of the modifier guard: Base UI toggles Space on keyup, so suppressing only
// the keydown let Cmd/Ctrl/Alt+Space toggle a focused switch.
import { cleanup, fireEvent, render } from '@testing-library/react';
import fc from 'fast-check';
import { afterEach, expect, it } from 'vitest';
import { Switch } from './index';

const key = fc.constantFrom(' ', 'Enter');

const step = fc.oneof(
  fc.record({ kind: fc.constant('click' as const) }),
  fc.record({ kind: fc.constant('plain' as const), key, shiftKey: fc.boolean() }),
  fc.record({
    kind: fc.constant('chord' as const),
    key,
    modifier: fc.constantFrom('ctrlKey' as const, 'metaKey' as const, 'altKey' as const),
    repeats: fc.nat({ max: 2 }),
    end: fc.constantFrom('key first' as const, 'modifier first' as const, 'blur' as const),
  })
);

afterEach(cleanup);

// Each run mounts a React tree; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

it(
  'toggles once per unmodified press or click and never on a modifier chord',
  () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), (steps) => {
        const view = render(<Switch aria-label="Subject" />);
        try {
          const element = view.getByRole('switch');
          let expected = false;
          for (const s of steps) {
            element.focus();
            if (s.kind === 'click') {
              fireEvent.click(element);
              expected = !expected;
            } else if (s.kind === 'plain') {
              fireEvent.keyDown(element, s);
              fireEvent.keyUp(element, s);
              expected = !expected;
            } else {
              const held = { key: s.key, [s.modifier]: true };
              // Once the modifier is up, the held key goes on repeating without it.
              const after = s.end === 'modifier first' ? { key: s.key } : held;
              fireEvent.keyDown(element, held);
              for (let i = 0; i < s.repeats; i += 1) {
                fireEvent.keyDown(element, { ...after, repeat: true });
              }
              if (s.end === 'blur') element.blur();
              else fireEvent.keyUp(element, after);
            }
            expect(element.getAttribute('aria-checked')).toBe(String(expected));
          }
        } finally {
          view.unmount();
        }
      }),
      { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
    );
  },
  timeout
);
