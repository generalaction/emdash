/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ExpandableImage } from './expandable-image';

afterEach(cleanup);

it('clicks in the zoom dialog do not reach an enclosing link', async () => {
  const onLinkClick = vi.fn((event: React.MouseEvent) => event.preventDefault());
  render(
    <a href="https://example.com/" onClick={onLinkClick}>
      <ExpandableImage src="https://example.com/a.png" alt="Diagram" />
    </a>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Expand image' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
  expect(onLinkClick).not.toHaveBeenCalled();
});
