/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { HoverCard, type HoverCardController } from './index';

afterEach(cleanup);

const controller = (open: boolean): HoverCardController => ({
  open,
  activeKey: 'row',
  getRowHoverProps: () => ({ onMouseEnter: () => {}, onMouseLeave: () => {} }),
  popupHoverProps: { onMouseEnter: () => {}, onMouseLeave: () => {} },
  handleOpenChange: () => {},
  close: () => {},
});

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));

it('opening and closing does not take focus', async () => {
  const anchor = document.body;
  const ui = (open: boolean) => (
    <>
      <input aria-label="Search" />
      <button type="button">Other</button>
      <HoverCard anchor={anchor} controller={controller(open)}>
        <a href="https://example.com/">Details</a>
      </HoverCard>
    </>
  );
  const { rerender } = render(ui(false));
  const input = screen.getByRole('textbox', { name: 'Search' });
  input.focus();

  rerender(ui(true));
  await screen.findByText('Details');
  await settle();
  expect(document.activeElement).toBe(input);

  rerender(ui(false));
  await settle();
  expect(document.activeElement).toBe(input);
});
