// @vitest-environment jsdom
/**
 * Law: list arrow-key navigation never handles a key event whose target is inside an input,
 * textarea, select, role="textbox", or any [contenteditable] element, whatever the attribute's
 * value ("", "true", "plaintext-only", "false", ...) and however deep the target sits in it;
 * outside such elements (and interactive controls) ArrowDown/ArrowUp/Enter are handled.
 *
 * Guards 4c464feacb (#2203): list navigation handled arrow keys and Enter typed in inputs and
 * editable elements, because the hook had no editable-target check. 43f044dcf3 in the same PR
 * only widened that new check (to any [contenteditable]) before merge, so it is not claimed.
 */
import fc from 'fast-check';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { useArrowKeyNavigation } from './use-arrow-key-navigation';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Editable =
  | { tag: 'input' | 'textarea' | 'select' }
  | { tag: 'div'; role: 'textbox' }
  | { tag: 'div' | 'span' | 'p'; contenteditable: string };

const editableArb: fc.Arbitrary<Editable> = fc.oneof(
  fc.record({ tag: fc.constantFrom('input' as const, 'textarea' as const, 'select' as const) }),
  fc.record({ tag: fc.constant('div' as const), role: fc.constant('textbox' as const) }),
  fc.record({
    tag: fc.constantFrom('div' as const, 'span' as const, 'p' as const),
    contenteditable: fc.constantFrom('', 'true', 'plaintext-only', 'false', 'TRUE', 'inherit'),
  })
);

function build(editable: Editable): HTMLElement {
  const element = document.createElement(editable.tag);
  if ('role' in editable) element.setAttribute('role', editable.role);
  if ('contenteditable' in editable)
    element.setAttribute('contenteditable', editable.contenteditable);
  return element;
}

const keyArb = fc.constantFrom('ArrowDown', 'ArrowUp', 'Enter');

async function withHook(
  count: number,
  body: (state: { selected: () => number; onEnter: ReturnType<typeof vi.fn> }) => Promise<void>
): Promise<void> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const onEnter = vi.fn();
  let selected = 0;
  function Harness() {
    selected = useArrowKeyNavigation(count, onEnter).selectedIndex;
    return null;
  }
  await act(async () => root.render(createElement(Harness)));
  try {
    await body({ selected: () => selected, onEnter });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

async function press(target: HTMLElement, key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('useArrowKeyNavigation editable gating (property)', () => {
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

  it(
    'ignores keys from inside editable elements and handles them elsewhere',
    { timeout },
    async () => {
      await fc.assert(
        fc.asyncProperty(
          editableArb,
          fc.nat({ max: 3 }),
          fc.array(keyArb, { minLength: 1, maxLength: 5 }),
          async (editable, depth, keys) => {
            await withHook(3, async ({ selected, onEnter }) => {
              const host = build(editable);
              let target = host;
              // Inputs cannot hold children; nest plain elements inside the others.
              if (editable.tag === 'div' || editable.tag === 'span' || editable.tag === 'p') {
                for (let i = 0; i < depth; i++) {
                  const child = document.createElement('span');
                  target.appendChild(child);
                  target = child;
                }
              }
              const outside = document.createElement('div');
              document.body.append(host, outside);
              try {
                for (const key of keys) {
                  const event = await press(target, key);
                  expect(event.defaultPrevented, `${key} inside ${host.outerHTML}`).toBe(false);
                }
                expect(selected()).toBe(0);
                expect(onEnter).not.toHaveBeenCalled();

                const handled = await press(outside, 'ArrowDown');
                expect(handled.defaultPrevented).toBe(true);
                expect(selected()).toBe(1);
              } finally {
                host.remove();
                outside.remove();
              }
            });
          }
        ),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    }
  );
});
