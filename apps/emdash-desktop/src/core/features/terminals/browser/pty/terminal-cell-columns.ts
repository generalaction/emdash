type CellLike = {
  getChars(): string;
  getWidth(): number;
};

type LineWithCells = {
  /** The terminal width in cells. */
  length: number;
  getCell(index: number): CellLike | undefined;
};

/**
 * Maps offsets in a row's text to 1-based cell columns. They differ after a wide character, which
 * is one character in the text but takes two cells.
 */
export function columnMapForLine(line: object): (offset: number) => number {
  if (!hasCellAccess(line)) {
    return (offset) => offset + 1;
  }

  const offsetColumns: number[] = [];
  for (let cellIndex = 0; cellIndex < line.length; cellIndex += 1) {
    const cell = line.getCell(cellIndex);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || ' ';
    const column = cellIndex + 1;
    for (let i = 0; i < chars.length; i += 1) {
      offsetColumns.push(column);
    }
  }
  // One past the text is the column after the row's last cell.
  offsetColumns.push(line.length + 1);
  return (offset) => offsetColumns[offset] ?? offset + 1;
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
