/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render } from '@testing-library/react';
import fc from 'fast-check';
import { createElement, useEffect, type ComponentProps } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ShowHide } from './index';

// Law: over any sequence of visible toggles, a lazy ShowHide has its children mounted iff it has
// been visible at least once, and an eager one always; once mounted, children are never
// unmounted or remounted by hiding (state is preserved), and they are marked hidden exactly when
// visible is false.
//
// Guards 668b9fa9eb (PR#2234): the task sidebar's Changes panel (and its git work) mounted
// while hidden because ShowHide had no lazy mode.

afterEach(cleanup);

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('ShowHide', () => {
  it(
    'mounts lazy children on first show and keeps every mounted child alive',
    () => {
      fc.assert(
        fc.property(
          fc.boolean(),
          fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }),
          (lazy, steps) => {
            let mounts = 0;
            let unmounts = 0;
            function Child() {
              useEffect(() => {
                mounts += 1;
                return () => {
                  unmounts += 1;
                };
              }, []);
              return createElement('span', { 'data-testid': 'child' });
            }
            const view = (visible: boolean) =>
              createElement(
                ShowHide,
                // The child is passed as createElement's third argument, not as a prop.
                { visible, lazy } as ComponentProps<typeof ShowHide>,
                createElement(Child)
              );
            const { container, rerender, unmount } = render(view(steps[0]));
            let seenVisible = false;
            for (const [i, visible] of steps.entries()) {
              if (i > 0) act(() => rerender(view(visible)));
              seenVisible ||= visible;
              const shouldBeMounted = !lazy || seenVisible;
              expect(container.querySelector('[data-testid="child"]') !== null).toBe(
                shouldBeMounted
              );
              expect(mounts).toBe(shouldBeMounted ? 1 : 0);
              expect(unmounts).toBe(0);
              if (shouldBeMounted) {
                const wrapper = container.querySelector('[data-slot="show-hide"]');
                expect(wrapper?.hasAttribute('data-hidden')).toBe(!visible);
              }
            }
            unmount();
          }
        ),
        interrupt
      );
    },
    timeout
  );
});
