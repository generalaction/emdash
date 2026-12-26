/**
 * ChatState persistence unit tests.
 *
 * Tests the per-conversation state that must survive view dispose/recreate
 * (e.g. tab switch): viewState (collapse), scroll mode constructors, and heightmap.
 */

import { describe, expect, it, vi } from 'vitest';
import type { ChatContext } from '../chat-context';
import { createChatState } from './chat-state';
import { tailMode, pinTopMode } from './scroll-mode';
import { createViewState } from './view-state';

// createParseCaches pulls in a DOM-only markdown parser; these tests never parse.
vi.mock('../core/caches', () => ({ createParseCaches: () => ({ clearAll() {} }) }));

// ── viewState (collapse) ──────────────────────────────────────────────────────

describe('createViewState', () => {
  it('starts with all items expanded (none collapsed)', () => {
    const vs = createViewState();
    expect(vs.isCollapsed('item-1')).toBe(false);
  });

  it('toggleCollapsed marks an item collapsed', () => {
    const vs = createViewState();
    vs.toggleCollapsed('item-1');
    expect(vs.isCollapsed('item-1')).toBe(true);
  });

  it('double-toggle restores expanded state', () => {
    const vs = createViewState();
    vs.toggleCollapsed('x');
    vs.toggleCollapsed('x');
    expect(vs.isCollapsed('x')).toBe(false);
  });

  it('setCollapsed(true) collapses, setCollapsed(false) expands', () => {
    const vs = createViewState();
    vs.setCollapsed('a', true);
    expect(vs.isCollapsed('a')).toBe(true);
    vs.setCollapsed('a', false);
    expect(vs.isCollapsed('a')).toBe(false);
  });
});

// ── scroll mode ──────────────────────────────────────────────────────────────

describe('ScrollMode (plain object semantics)', () => {
  it('tailMode() produces { kind: tail }', () => {
    const mode = tailMode();
    expect(mode.kind).toBe('tail');
  });

  it('pinTopMode() produces a top-edge anchor with offset 0', () => {
    const mode = pinTopMode('user-msg-3');
    expect(mode.kind).toBe('anchor');
    if (mode.kind === 'anchor') {
      expect(mode.itemId).toBe('user-msg-3');
      expect(mode.edge).toBe('top');
      expect(mode.offset).toBe(0);
    }
  });
});

// ── heightmap ─────────────────────────────────────────────────────────────────

describe('ChatState heightmap', () => {
  it('keeps measured heights and the snapshot width, overwriting re-measured units', () => {
    const state = createChatState({} as ChatContext);
    expect(state.heightmap.lastWidth).toBe(0);

    state.heightmap.setAll([
      ['item-1#self', 100],
      ['item-2#self', 64],
    ]);
    state.heightmap.setAll([['item-1#self', 150]]);
    state.heightmap.lastWidth = 760;

    expect(state.heightmap.get('item-1#self')).toBe(150);
    expect(state.heightmap.get('item-2#self')).toBe(64);
    expect(state.heightmap.get('item-3#self')).toBeUndefined();
    expect(state.heightmap.lastWidth).toBe(760);
    state.dispose();
  });
});
