/**
 * @vitest-environment jsdom
 */
import { controlVariants } from '@styles/recipes/control.css';
import { cleanup, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it } from 'vitest';
import { ToggleGroup } from './index';

afterEach(cleanup);

it('ToggleGroup.Item keeps its own slot name, defaults to size xs and forwards its ref', () => {
  const ref = createRef<HTMLButtonElement>();
  render(
    <ToggleGroup.Root>
      <ToggleGroup.Item ref={ref} value="list">
        List
      </ToggleGroup.Item>
    </ToggleGroup.Root>
  );

  const item = screen.getByRole('button', { name: 'List' });
  expect(item.getAttribute('data-slot')).toBe('toggle-group-item');
  expect(item.className).toBe(
    controlVariants({ variant: 'ghost', tone: 'neutral', size: 'xs', icon: false })
  );
  expect(ref.current).toBe(item);
});
