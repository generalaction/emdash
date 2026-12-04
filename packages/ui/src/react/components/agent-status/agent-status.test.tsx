/**
 * @vitest-environment jsdom
 */
// Exhaustive over the status kinds: every active status renders one labelled image whose glyph
// is an SVG (no text), and `idle`/`null` render nothing.
//
// Guards #2998: the "working" indicator was a braille text spinner, which renders as font
// glyphs and did not match the box the other statuses draw in; it is now a 3×3 dot-grid SVG.
import { cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentStatus, type AgentStatusKind } from './agent-status';

afterEach(cleanup);

// jsdom has no matchMedia; a reduced-motion answer keeps any animated glyph on a static frame,
// so a text spinner renders (and fails the assertions) instead of throwing.
beforeAll(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query }));
});
afterAll(() => {
  vi.unstubAllGlobals();
});

const ACTIVE = ['working', 'awaiting-input', 'error', 'completed'] as const;

describe('AgentStatus (exhaustive over statuses)', () => {
  it.each(ACTIVE)('%s renders a labelled SVG glyph and no text', (status) => {
    const { container } = render(<AgentStatus status={status} size={20} />);
    const root = container.querySelector('[role="img"]');
    expect(root?.getAttribute('data-status')).toBe(status);
    expect(root?.getAttribute('aria-label')).toBeTruthy();
    expect(root?.children).toHaveLength(1);
    expect(root?.firstElementChild?.tagName.toLowerCase()).toBe('svg');
    expect(root?.textContent).toBe('');
  });

  it('working draws the 3×3 dot grid', () => {
    const { container } = render(<AgentStatus status="working" />);
    expect(container.querySelectorAll('svg circle')).toHaveLength(9);
  });

  it.each(['idle', null] as Array<AgentStatusKind | null>)('%s renders nothing', (status) => {
    const { container } = render(<AgentStatus status={status} />);
    expect(container.innerHTML).toBe('');
  });
});
