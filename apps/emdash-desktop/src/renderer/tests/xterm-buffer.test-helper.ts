export type MockCell = {
  chars: string;
  width: number;
};

export class MockBufferLine {
  readonly length: number;
  readonly getCell?: (index: number) => { getChars(): string; getWidth(): number } | undefined;
  private readonly cells?: MockCell[];

  constructor(
    private readonly text: string,
    readonly isWrapped = false,
    cellsOrColumns?: MockCell[] | number
  ) {
    const cells =
      typeof cellsOrColumns === 'number' ? padCells(text, cellsOrColumns) : cellsOrColumns;
    this.cells = cells;
    this.length = cells?.length ?? text.length;
    if (cells) {
      this.getCell = (index: number) => {
        const cell = cells[index];
        if (!cell) return undefined;
        return { getChars: () => cell.chars, getWidth: () => cell.width };
      };
    }
  }

  translateToString(trimRight = false): string {
    if (!this.cells) return this.text;
    let end = this.cells.length;
    while (trimRight && end > 0 && this.cells[end - 1]?.chars === '') end -= 1;
    return this.cells
      .slice(0, end)
      .filter((cell) => cell.width > 0)
      .map((cell) => cell.chars || ' ')
      .join('');
  }
}

function padCells(text: string, columns: number): MockCell[] {
  const cells = cellsFor(text);
  while (cells.length < columns) cells.push({ chars: '', width: 1 });
  return cells;
}

export function cellsFor(text: string): MockCell[] {
  return Array.from(text).flatMap((chars) =>
    /\p{Script=Han}/u.test(chars)
      ? [
          { chars, width: 2 },
          { chars: '', width: 0 },
        ]
      : [{ chars, width: 1 }]
  );
}

export function makeBuffer(lines: MockBufferLine[]) {
  return { getLine: (index: number): MockBufferLine | undefined => lines[index] };
}

export function softWrap(text: string, width: number): MockBufferLine[] {
  const rows: MockBufferLine[] = [];
  for (let offset = 0; offset < text.length; offset += width) {
    rows.push(new MockBufferLine(text.slice(offset, offset + width), offset > 0));
  }
  return rows;
}
