import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { userEvent } from 'vitest/browser';
import { ResetToDefaultButton } from './ResetToDefaultButton';

afterEach(async () => {
  await cleanup();
});

describe('ResetToDefaultButton', () => {
  it('renders a single button', async () => {
    const onReset = vi.fn();
    const { container } = await render(<ResetToDefaultButton onReset={onReset} />);

    expect(container.querySelectorAll('button')).toHaveLength(1);

    await userEvent.keyboard('{Tab}');
    await userEvent.keyboard('{Enter}');
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
