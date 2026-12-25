type CellLike = {
  getChars(): string;
  getWidth(): number;
};

type LineWithCells = {
  /** The terminal width in cells. */
  length: number;
  getCell(index: number): CellLike | undefined;
};

export type CellColumns = {
  /** The 1-based column of the cell that holds the character at this offset. */
  start(offset: number): number;
  /** The column after that cell. */
  end(offset: number): number;
};

/**
 * Maps offsets in a row's text to cell columns. They differ after a wide character, which is one
 * character in the text but takes two cells, and after several characters combined in one cell.
 */
export function cellColumnsForLine(line: object): CellColumns {
  if (!hasCellAccess(line)) {
    return { start: (offset) => offset + 1, end: (offset) => offset + 2 };
  }

  const starts: number[] = [];
  const ends: number[] = [];
  for (let cellIndex = 0; cellIndex < line.length; cellIndex += 1) {
    const cell = line.getCell(cellIndex);
    const width = cell?.getWidth() ?? 0;
    if (!cell || width === 0) continue;
    const chars = cell.getChars() || ' ';
    const column = cellIndex + 1;
    for (let i = 0; i < chars.length; i += 1) {
      starts.push(column);
      ends.push(column + width);
    }
  }
  return {
    start: (offset) => starts[offset] ?? offset + 1,
    end: (offset) => ends[offset] ?? offset + 2,
  };
}

export function columnMapForLine(line: object): (offset: number) => number {
  return cellColumnsForLine(line).start;
}

/** Whether the row has text up to the terminal's last column. */
export function lineFillsWidth(line: object): boolean {
  if (!hasCellAccess(line)) return false;
  const last = line.getCell(line.length - 1);
  // A zero-width last cell is the second half of a wide character.
  return last !== undefined && (last.getWidth() === 0 || last.getChars() !== '');
}

function hasCellAccess(line: object): line is LineWithCells {
  return (
    'length' in line &&
    'getCell' in line &&
    typeof line.length === 'number' &&
    typeof line.getCell === 'function'
  );
}
