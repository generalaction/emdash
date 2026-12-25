/**
 * spacing.ts — unit tests.
 *
 * Covers:
 *   1. collapse(): max-semantics, tie-breaking, zeros.
 *   2. resolveSeamGap(): uses declared margins, defaults to 0 for unknown kinds.
 */

import { describe, expect, it } from 'vitest';
import { collapse, resolveSeamGap } from './spacing';
import type { Margin } from './spacing';

describe('collapse', () => {
  it('returns the larger of the two values', () => {
    expect(collapse(10, 4)).toBe(10);
    expect(collapse(4, 10)).toBe(10);
  });

  it('returns the value when both are equal (tie)', () => {
    expect(collapse(6, 6)).toBe(6);
  });

  it('returns 0 when both are 0', () => {
    expect(collapse(0, 0)).toBe(0);
  });

  it('handles one side being 0', () => {
    expect(collapse(0, 8)).toBe(8);
    expect(collapse(8, 0)).toBe(8);
  });
});

describe('resolveSeamGap', () => {
  const margins: Record<string, Margin> = {
    message: { top: 8, bottom: 8 },
    tool: { top: 2, bottom: 2 },
    diff: { top: 2, bottom: 6 },
  };
  const marginOf = (k: string): Margin | undefined => margins[k];

  it('returns max of adjacent declared margins (symmetric)', () => {
    // tool.bottom=2, tool.top=2 → max(2,2)=2
    expect(resolveSeamGap('tool', 'tool', marginOf)).toBe(2);
  });

  it('returns max of adjacent declared margins (asymmetric)', () => {
    // tool.bottom=2, message.top=8 → max(2,8)=8
    expect(resolveSeamGap('tool', 'message', marginOf)).toBe(8);
    // diff.bottom=6, tool.top=2 → max(6,2)=6
    expect(resolveSeamGap('diff', 'tool', marginOf)).toBe(6);
  });

  it('defaults to 0 when prev kind has no margin', () => {
    // unknown.bottom=0, tool.top=2 → max(0,2)=2
    expect(resolveSeamGap('unknown', 'tool', marginOf)).toBe(2);
  });

  it('defaults to 0 when cur kind has no margin', () => {
    // tool.bottom=2, unknown.top=0 → max(2,0)=2
    expect(resolveSeamGap('tool', 'unknown', marginOf)).toBe(2);
  });

  it('defaults to 0 for both sides when neither kind has a margin', () => {
    // 0 on both sides → max(0,0)=0
    expect(resolveSeamGap('x', 'y', marginOf)).toBe(0);
  });
});
