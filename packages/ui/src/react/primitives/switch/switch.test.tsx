/** @vitest-environment jsdom */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Switch, type SwitchProps } from './index';

type Modifier = 'Control' | 'Meta' | 'Alt';
type Key = ' ' | 'Enter';

const MODIFIERS: Modifier[] = ['Control', 'Meta', 'Alt'];
const FLAGS = { Control: 'ctrlKey', Meta: 'metaKey', Alt: 'altKey', Shift: 'shiftKey' } as const;

beforeAll(() => {
  // jsdom has no PointerEvent; base-ui forwards activation to its hidden input with one.
  if (!window.PointerEvent) vi.stubGlobal('PointerEvent', window.MouseEvent);
});

afterEach(cleanup);

function setup(props: SwitchProps = {}) {
  const view = render(<Switch aria-label="Subject" {...props} />);
  const element = view.getByRole('switch');
  const isOn = () => element.getAttribute('aria-checked') === 'true';
  return { element, isOn };
}

const flags = (modifier?: keyof typeof FLAGS) => (modifier ? { [FLAGS[modifier]]: true } : {});

function press(element: HTMLElement, key: Key, modifier?: keyof typeof FLAGS) {
  fireEvent.keyDown(element, { key, ...flags(modifier) });
  fireEvent.keyUp(element, { key, ...flags(modifier) });
}

/** Presses the chord, letting go of either the key or the modifier first. */
function chord(element: HTMLElement, modifier: Modifier, key: Key, releaseFirst: 'key' | 'mod') {
  fireEvent.keyDown(element, { key: modifier, ...flags(modifier) });
  fireEvent.keyDown(element, { key, ...flags(modifier) });
  if (releaseFirst === 'key') {
    fireEvent.keyUp(element, { key, ...flags(modifier) });
    fireEvent.keyUp(element, { key: modifier });
  } else {
    fireEvent.keyUp(element, { key: modifier });
    fireEvent.keyUp(element, { key });
  }
}

describe('Switch modifier chords', () => {
  const cases = MODIFIERS.flatMap((modifier) =>
    ([' ', 'Enter'] as const).flatMap((key) =>
      (['key', 'mod'] as const).map((releaseFirst) => ({
        modifier,
        key,
        releaseFirst,
        name: `${modifier}+${key === ' ' ? 'Space' : key}, ${releaseFirst === 'key' ? 'key' : 'modifier'} released first`,
      }))
    )
  );

  it.each(cases)(
    'ignores $name, then still toggles on Space',
    ({ modifier, key, releaseFirst }) => {
      const onCheckedChange = vi.fn();
      const { element, isOn } = setup({ onCheckedChange });
      chord(element, modifier, key, releaseFirst);
      expect(onCheckedChange).not.toHaveBeenCalled();
      expect(isOn()).toBe(false);

      press(element, ' ');
      expect(onCheckedChange).toHaveBeenCalledTimes(1);
      expect(isOn()).toBe(true);
    }
  );

  it.each([' ', 'Enter'] as const)(
    'ignores a held %j that keeps repeating after the modifier is released',
    (key) => {
      const { element, isOn } = setup();
      fireEvent.keyDown(element, { key, metaKey: true });
      fireEvent.keyDown(element, { key, metaKey: true, repeat: true });
      fireEvent.keyUp(element, { key: 'Meta' });
      // fireEvent returns false when the default action, such as scrolling, is prevented.
      expect(fireEvent.keyDown(element, { key, repeat: true })).toBe(false);
      fireEvent.keyUp(element, { key });
      expect(isOn()).toBe(false);

      press(element, key);
      expect(isOn()).toBe(true);
    }
  );

  it('ignores a Space release whose press never reached the switch', () => {
    const { element, isOn } = setup();
    // The OS consumed the Cmd+Space keydown and Cmd was released first.
    fireEvent.keyUp(element, { key: ' ' });
    expect(isOn()).toBe(false);
  });

  it('ignores Space when a modifier is added before release', () => {
    const { element, isOn } = setup();
    fireEvent.keyDown(element, { key: ' ' });
    fireEvent.keyUp(element, { key: ' ', ctrlKey: true });
    expect(isOn()).toBe(false);
  });

  it('toggles on the next Space when focus was lost during a chord', () => {
    const { element, isOn } = setup();
    element.focus();
    fireEvent.keyDown(element, { key: ' ', metaKey: true });
    element.blur();
    element.focus();
    press(element, ' ');
    expect(isOn()).toBe(true);
  });
});

describe('Switch activation', () => {
  it.each([
    [' ', undefined],
    [' ', 'Shift'],
    ['Enter', undefined],
    ['Enter', 'Shift'],
  ] as const)('toggles on and off with %j (%s)', (key, modifier) => {
    const { element, isOn } = setup();
    press(element, key, modifier);
    expect(isOn()).toBe(true);
    press(element, key, modifier);
    expect(isOn()).toBe(false);
  });

  it('toggles once for a held Space', () => {
    const onCheckedChange = vi.fn();
    const { element } = setup({ onCheckedChange });
    fireEvent.keyDown(element, { key: ' ' });
    fireEvent.keyDown(element, { key: ' ', repeat: true });
    fireEvent.keyUp(element, { key: ' ' });
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
  });

  it('toggles on click, with or without a modifier', () => {
    const { element, isOn } = setup();
    fireEvent.click(element);
    expect(isOn()).toBe(true);
    fireEvent.click(element, { metaKey: true });
    expect(isOn()).toBe(false);
  });

  it('stays off while disabled', () => {
    const { element, isOn } = setup({ disabled: true });
    press(element, ' ');
    press(element, 'Enter');
    fireEvent.click(element);
    expect(isOn()).toBe(false);
  });

  it.each([undefined, 'Meta'] as const)('passes key events to the caller (%s)', (modifier) => {
    const onKeyDown = vi.fn();
    const onKeyUp = vi.fn();
    const { element } = setup({ onKeyDown, onKeyUp });
    press(element, ' ', modifier);
    const expected = expect.objectContaining({ key: ' ', metaKey: modifier === 'Meta' });
    expect(onKeyDown).toHaveBeenCalledExactlyOnceWith(expected);
    expect(onKeyUp).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it('lets the caller suppress a plain Space', () => {
    const { element, isOn } = setup({ onKeyUp: (event) => event.preventBaseUIHandler() });
    press(element, ' ');
    expect(isOn()).toBe(false);
  });
});
