/**
 * Pressing the pin button and moving the pointer must not start a drag of its
 * row: the row's drag listener (dnd-kit's onPointerDown) never sees the press,
 * even though the tooltip trigger adds an onPointerDown of its own.
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PinToggle } from './task-item';

vi.mock('@core/features/conversations/browser/acp/acp-chat-store', () => ({
  AcpChatStore: class {},
}));
vi.mock('@core/features/conversations/browser/acp/acp-chat-panel', () => ({
  AcpChatPanel: () => null,
}));

afterEach(cleanup);

describe('PinToggle', () => {
  it('toggles the pin without passing the press to the row', () => {
    const rowPointerDown = vi.fn();
    const onToggle = vi.fn();
    const { getByRole } = render(
      createElement(
        'div',
        { onPointerDown: rowPointerDown },
        createElement(PinToggle, {
          taskName: 'Fix login',
          isPinned: false,
          onToggle,
        })
      )
    );
    const button = getByRole('button', { name: 'Pin task Fix login' });

    fireEvent.pointerDown(button);
    fireEvent.click(button);

    expect(rowPointerDown).not.toHaveBeenCalled();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('names the task and says Unpin on a pinned task, without aria-pressed', () => {
    const { getByRole } = render(
      createElement(PinToggle, {
        taskName: 'Fix login',
        isPinned: true,
        onToggle: () => {},
      })
    );
    const button = getByRole('button', { name: 'Unpin task Fix login' });
    expect(button.hasAttribute('aria-pressed')).toBe(false);
  });
});
