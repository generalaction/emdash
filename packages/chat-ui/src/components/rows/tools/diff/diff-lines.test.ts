import { describe, expect, it } from 'vitest';
import { computeDiffRows, countChanges } from './diff-lines';

describe('computeDiffRows', () => {
  it('adds one row per line of a new file that ends with a newline', () => {
    const rows = computeDiffRows(null, 'a\nb\n');

    expect(rows).toEqual([
      { type: 'add', text: 'a', newIdx: 0 },
      { type: 'add', text: 'b', newIdx: 1 },
    ]);
    expect(countChanges(rows)).toEqual({ adds: 2, dels: 0 });
  });

  it('does not add a blank row when both texts end with a newline', () => {
    expect(computeDiffRows('a\nb\n', 'a\nc\n')).toEqual([
      { type: 'context', text: 'a', oldIdx: 0, newIdx: 0 },
      { type: 'remove', text: 'b', oldIdx: 1 },
      { type: 'add', text: 'c', newIdx: 1 },
    ]);
  });

  it('shows a newline added at the end as a blank row', () => {
    expect(computeDiffRows('a', 'a\n')).toEqual([
      { type: 'context', text: 'a', oldIdx: 0, newIdx: 0 },
      { type: 'add', text: '', newIdx: 1 },
    ]);
  });
});
