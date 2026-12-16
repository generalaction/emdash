/** Geometry for a Markdown table with wrapping cells. */

import { layoutWithLines, measureNaturalWidth, prepareWithSegments } from '@chenglou/pretext';
import type { FontConfig } from '@core/config';
import type { TableCellLayout, TableLaidOut } from '@core/layout/layout-types';
import { reserveHeight } from '@core/layout/reserve-height';
import type { TableBlock } from '@core/markdown/document';
import {
  TABLE_BORDER,
  TABLE_CELL_PAD_X,
  TABLE_CELL_PAD_Y,
  TABLE_MIN_COL_W,
  TABLE_SCROLLBAR_SIZE,
} from './geometry';

type PreparedCell = { cell: ReturnType<typeof prepareWithSegments>; text: string };
type RowLayout = { cells: TableCellLayout[]; height: number };
type StreamingTableLayout = {
  available: number;
  fonts: FontConfig;
  epoch: number | undefined;
  colWidths: number[];
  header: RowLayout;
  rows: RowLayout[];
};

const streamingLayouts = new WeakMap<object, StreamingTableLayout>();

function fitColumnWidths(preferred: number[], available: number): number[] {
  const preferredWidth = preferred.reduce((sum, width) => sum + width, 0);
  if (preferredWidth <= available) {
    const extra = available - preferredWidth;
    const perColumn = Math.floor(extra / preferred.length);
    return preferred.map(
      (width, index) => width + perColumn + (index < extra % preferred.length ? 1 : 0)
    );
  }

  // Compact columns keep their natural size and prose columns retain a readable
  // minimum. Give the rest of the lane to columns in proportion to their demand.
  const minimums = preferred.map((width) => Math.min(width, TABLE_MIN_COL_W));
  const minimumWidth = minimums.reduce((sum, width) => sum + width, 0);
  if (minimumWidth >= available) return minimums;

  const extra = available - minimumWidth;
  const demand = preferredWidth - minimumWidth;
  let cumulativeDemand = 0;
  let assigned = 0;
  return preferred.map((width, index) => {
    cumulativeDemand += width - minimums[index];
    const nextAssigned = Math.round((extra * cumulativeDemand) / demand);
    const fitted = minimums[index] + nextAssigned - assigned;
    assigned = nextAssigned;
    return fitted;
  });
}

function preferredWidths(rows: PreparedCell[][], cellChrome: number[], minWidth: number): number[] {
  return cellChrome.map((chrome, index) => {
    let width = minWidth;
    for (const row of rows) {
      width = Math.max(width, Math.ceil(measureNaturalWidth(row[index].cell)) + chrome);
    }
    return width;
  });
}

function rowMatches(row: RowLayout, text: string[]): boolean {
  return row.cells.every((cell, index) => cell.text === (text[index] ?? ''));
}

export function layoutTable(
  block: TableBlock,
  blockTop: number,
  contentWidth: number,
  fonts: FontConfig,
  epoch?: number
): TableLaidOut {
  const available = Math.max(1, Math.floor(contentWidth - 2 * TABLE_BORDER));
  const columnCount = Math.max(1, block.header.length);
  const cellChrome = Array.from(
    { length: columnCount },
    (_, index) => 2 * TABLE_CELL_PAD_X + (index < columnCount - 1 ? TABLE_BORDER : 0)
  );
  const previous = block.streamKey ? streamingLayouts.get(block.streamKey) : undefined;
  const reusable =
    previous?.available === available &&
    previous.fonts === fonts &&
    previous.epoch === epoch &&
    previous.colWidths.length === columnCount &&
    rowMatches(previous.header, block.header)
      ? previous
      : undefined;
  const prepareRow = (row: string[], font: string): PreparedCell[] =>
    cellChrome.map((_, index) => {
      const text = row[index] ?? '';
      return { text, cell: prepareWithSegments(text, font) };
    });

  const preparedHeader = reusable ? [] : prepareRow(block.header, fonts.bold.font);
  // Header-based widths stay stable as cells arrive. Once the parser closes the
  // table, fit the columns to all its content.
  const preparedBody = block.streamKey
    ? []
    : block.rows.map((row) => prepareRow(row, fonts.body.font));
  const colWidths =
    reusable?.colWidths ??
    fitColumnWidths(
      preferredWidths(
        [preparedHeader, ...preparedBody],
        cellChrome,
        block.streamKey ? TABLE_MIN_COL_W : 0
      ),
      available
    );
  const tableWidth = colWidths.reduce((sum, width) => sum + width, 0);
  const { lineHeight } = fonts.body;
  // Render the measured line breaks so the cells cannot outgrow the reserved height.
  const layoutRow = (row: PreparedCell[]): RowLayout => {
    let rowHeight = lineHeight;
    const cells = row.map(({ cell, text }, index) => {
      const width = Math.max(1, colWidths[index] - cellChrome[index]);
      const { lines, height } = layoutWithLines(cell, width, lineHeight);
      rowHeight = Math.max(rowHeight, height);
      return { text, lines: lines.map((line) => line.text) };
    });
    return { cells, height: rowHeight + 2 * TABLE_CELL_PAD_Y };
  };
  const header = reusable?.header ?? layoutRow(preparedHeader);
  const rows = block.rows.map((row, index) => {
    const cached = reusable?.rows[index];
    return cached && rowMatches(cached, row)
      ? cached
      : layoutRow(preparedBody[index] ?? prepareRow(row, fonts.body.font));
  });
  if (block.streamKey) {
    streamingLayouts.set(block.streamKey, { available, fonts, epoch, colWidths, header, rows });
  }
  const content = rows.reduce((sum, row) => sum + row.height, header.height);
  const height =
    reserveHeight({ content, border: TABLE_BORDER, borderLines: rows.length + 2 }) +
    (tableWidth > available ? TABLE_SCROLLBAR_SIZE : 0);

  return {
    kind: 'table',
    id: block.id,
    top: blockTop,
    height,
    contentWidth: tableWidth,
    colWidths,
    tableWidth,
    header: header.cells,
    rows: rows.map((row) => row.cells),
  };
}
