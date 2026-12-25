/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import * as React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { Tooltip } from '../tooltip';
import { SplitButton } from './index';

afterEach(cleanup);

const options = [
  { id: 'create', label: 'Create PR' },
  { id: 'draft', label: 'Create draft PR' },
];

function openMenu() {
  const chevron = screen.getByRole('button', { name: 'More options' });
  fireEvent.mouseDown(chevron);
  fireEvent.click(chevron);
}

it('forwards ref and aria props', () => {
  const ref = React.createRef<HTMLDivElement>();
  const onAction = vi.fn();
  render(
    <SplitButton
      ref={ref}
      options={options}
      onAction={onAction}
      aria-disabled
      aria-description="Host unavailable"
    />
  );
  expect(ref.current).toBeInstanceOf(HTMLDivElement);
  expect(ref.current?.getAttribute('aria-description')).toBe('Host unavailable');

  const face = screen.getByRole('button', { name: 'Create PR' });
  const chevron = screen.getByRole('button', { name: 'More options' });
  expect(face.getAttribute('aria-disabled')).toBe('true');
  expect(chevron.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(face);
  expect(onAction).not.toHaveBeenCalled();
  openMenu();
  expect(screen.queryByRole('menu')).toBeNull();
});

it('works as a tooltip trigger while aria-disabled', async () => {
  render(
    <Tooltip.Root>
      <Tooltip.Trigger
        delay={0}
        render={<SplitButton options={options} onAction={() => {}} aria-disabled />}
      />
      <Tooltip.Content>Host unavailable</Tooltip.Content>
    </Tooltip.Root>
  );
  const root = screen.getByRole('button', { name: 'Create PR' }).parentElement!;
  fireEvent.mouseEnter(root);
  fireEvent.mouseMove(root);
  expect(await screen.findByText('Host unavailable')).toBeTruthy();
});

it('still fires the selected action and opens the menu when enabled', async () => {
  const onAction = vi.fn();
  render(<SplitButton options={options} selectedId="draft" onAction={onAction} />);
  fireEvent.click(screen.getByRole('button', { name: 'Create draft PR' }));
  expect(onAction).toHaveBeenCalledExactlyOnceWith('draft');
  openMenu();
  expect(await screen.findByRole('menu')).toBeTruthy();
});
