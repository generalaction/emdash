/**
 * @vitest-environment jsdom
 */
import { act, cleanup, render } from '@testing-library/react';
import fc from 'fast-check';
import { createElement, useEffect, type ComponentProps } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { ShowHide } from './index';

// Law: over any sequence of visible toggles, ShowHide keeps its children mounted, never unmounts
// or remounts them by hiding (state is preserved), and marks them hidden exactly when visible is
// false.

afterEach(cleanup);

// Each run mounts React trees; at high run counts this exceeds Vitest's default timeout.
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

describe('ShowHide', () => {
  it(
    'keeps its children mounted through any sequence of toggles',
    () => {
      fc.assert(
        fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 10 }), (steps) => {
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
              { visible } as ComponentProps<typeof ShowHide>,
              createElement(Child)
            );
          const { container, rerender, unmount } = render(view(steps[0]));
          for (const [i, visible] of steps.entries()) {
            if (i > 0) act(() => rerender(view(visible)));
            expect(container.querySelector('[data-testid="child"]')).not.toBeNull();
            expect(mounts).toBe(1);
            expect(unmounts).toBe(0);
            const wrapper = container.querySelector('[data-slot="show-hide"]');
            expect(wrapper?.hasAttribute('data-hidden')).toBe(!visible);
          }
          unmount();
        }),
        interrupt
      );
    },
    timeout
  );
});
