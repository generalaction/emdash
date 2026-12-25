import { describe, expect, it, vi } from 'vitest';
import {
  collectTerminalSearchMatches,
  getNextTerminalSearchIndex,
  type TerminalSearchBufferLike,
  type TerminalSearchBufferLineLike,
  type TerminalSearchMatch,
} from '@core/features/terminals/browser/pty/terminal-search';

class MockBufferLine implements TerminalSearchBufferLineLike {
  constructor(
    private readonly text: string,
    readonly isWrapped: boolean = false
  ) {}

  translateToString(): string {
    return this.text;
  }
}

function makeBuffer(lines: Array<{ text: string; isWrapped?: boolean }>): TerminalSearchBufferLike {
  const bufferLines = lines.map((line) => new MockBufferLine(line.text, line.isWrapped ?? false));
  return {
    length: bufferLines.length,
    getLine: (index: number) => bufferLines[index],
  };
}

/** Rows of cells like xterm's, where a wide character takes two. */
function makeCellBuffer(rows: string[], cols: number): TerminalSearchBufferLike {
  const lines = rows.map((text, row) => {
    const cells = Array.from(text).flatMap((chars) =>
      /\p{Script=Han}/u.test(chars)
        ? [
            { chars, width: 2 },
            { chars: '', width: 0 },
          ]
        : [{ chars, width: 1 }]
    );
    while (cells.length < cols) cells.push({ chars: '', width: 1 });
    return {
      isWrapped: row > 0,
      length: cols,
      getCell: (index: number) => {
        const cell = cells[index];
        return cell && { getChars: () => cell.chars, getWidth: () => cell.width };
      },
      translateToString: () =>
        cells
          .filter((cell) => cell.width > 0)
          .map((cell) => cell.chars || ' ')
          .join(''),
    };
  });
  return { length: lines.length, getLine: (index) => lines[index] };
}

describe('terminal-search', () => {
  it('match after a wide character is in cell columns', () => {
    expect(collectTerminalSearchMatches(makeCellBuffer(['中ab'], 10), 'ab')).toEqual([
      { row: 0, col: 2, length: 2 },
    ]);
  });

  it('counts both cells of a wide character inside a match', () => {
    expect(collectTerminalSearchMatches(makeCellBuffer(['a中b'], 10), 'a中b')).toEqual([
      { row: 0, col: 0, length: 4 },
    ]);
  });

  it('reaches the last column when a wide character comes before the match', () => {
    expect(collectTerminalSearchMatches(makeCellBuffer(['中ab'], 4), 'ab')).toEqual([
      { row: 0, col: 2, length: 2 },
    ]);
  });

  it('selects the whole cell when a match ends inside a combined character', () => {
    const cells = ['x', 'e\u0301', 'y'];
    const line = {
      length: cells.length,
      getCell: (index: number) =>
        cells[index] ? { getChars: () => cells[index]!, getWidth: () => 1 } : undefined,
      translateToString: () => cells.join(''),
    };
    expect(collectTerminalSearchMatches({ length: 1, getLine: () => line }, 'e')).toEqual([
      { row: 0, col: 1, length: 1 },
    ]);
  });

  it('reads the cells of a row once per search', () => {
    const buffer = makeCellBuffer(['aaaaaaaa'], 8);
    const line = buffer.getLine(0) as unknown as { getCell(index: number): unknown };
    const getCell = vi.spyOn(line, 'getCell');
    expect(collectTerminalSearchMatches(buffer, 'a')).toHaveLength(8);
    expect(getCell).toHaveBeenCalledTimes(8);
  });

  it('measures a match that wraps onto the next row in cells', () => {
    expect(collectTerminalSearchMatches(makeCellBuffer(['中ab', '中c'], 4), 'b中c')).toEqual([
      { row: 0, col: 3, length: 4 },
    ]);
  });

  it('finds case-insensitive matches on buffer rows', () => {
    const buffer = makeBuffer([{ text: 'Alpha beta' }, { text: 'beta gamma' }]);

    expect(collectTerminalSearchMatches(buffer, 'BETA')).toEqual<TerminalSearchMatch[]>([
      { row: 0, col: 6, length: 4 },
      { row: 1, col: 0, length: 4 },
    ]);
  });

  it('maps wrapped-line matches back to the physical row and column', () => {
    const buffer = makeBuffer([
      { text: 'Hello ', isWrapped: false },
      { text: 'world', isWrapped: true },
      { text: 'separate line', isWrapped: false },
    ]);

    expect(collectTerminalSearchMatches(buffer, 'world')).toEqual<TerminalSearchMatch[]>([
      { row: 1, col: 0, length: 5 },
    ]);
  });

  it('cycles forward and backward through matches', () => {
    const matches: TerminalSearchMatch[] = [
      { row: 0, col: 1, length: 3 },
      { row: 3, col: 2, length: 3 },
      { row: 7, col: 0, length: 3 },
    ];

    expect(getNextTerminalSearchIndex(matches, null, 'next')).toBe(0);
    expect(getNextTerminalSearchIndex(matches, null, 'prev')).toBe(2);
    expect(getNextTerminalSearchIndex(matches, matches[0], 'next')).toBe(1);
    expect(getNextTerminalSearchIndex(matches, matches[0], 'prev')).toBe(2);
    expect(getNextTerminalSearchIndex(matches, matches[2], 'next')).toBe(0);
  });
});
