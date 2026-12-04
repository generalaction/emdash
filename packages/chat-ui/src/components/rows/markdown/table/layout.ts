/** Pure geometry for a Markdown table with wrapping cells. */

import { layoutWithLines, measureNaturalWidth, prepareWithSegments } from '@chenglou/pretext';
import type { FontConfig } from '@core/config';
import type { TableLaidOut } from '@core/layout/layout-types';
import { reserveHeight } from '@core/layout/reserve-height';
import type { TableBlock } from '@core/markdown/document';
import {
  TABLE_BORDER,
  TABLE_CELL_PAD_X,
  TABLE_CELL_PAD_Y,
  TABLE_MIN_COL_W,
  TABLE_SCROLLBAR_SIZE,
} from './geometry';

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

export function layoutTable(
  block: TableBlock,
  blockTop: number,
  contentWidth: number,
  fonts: FontConfig
): TableLaidOut {
  const available = Math.max(1, Math.floor(contentWidth - 2 * TABLE_BORDER));
  const columnCount = Math.max(1, block.header.length);
  const cellChrome = Array.from(
    { length: columnCount },
    (_, index) => 2 * TABLE_CELL_PAD_X + (index < columnCount - 1 ? TABLE_BORDER : 0)
  );
  const preferred = [...cellChrome];
  const rows = [block.header, ...block.rows].map((row, rowIndex) => {
    const { font } = rowIndex === 0 ? fonts.bold : fonts.body;
    return cellChrome.map((chrome, index) => {
      const text = row[index] ?? '';
      const cell = prepareWithSegments(text, font);
      preferred[index] = Math.max(preferred[index], Math.ceil(measureNaturalWidth(cell)) + chrome);
      return { cell, text };
    });
  });

  const colWidths = fitColumnWidths(preferred, available);
  const tableWidth = colWidths.reduce((sum, width) => sum + width, 0);
  const { lineHeight } = fonts.body;
  let content = 0;
  // Render the measured line breaks so the cells cannot outgrow the reserved height.
  const [header, ...body] = rows.map((row) => {
    let rowHeight = lineHeight;
    const cells = row.map(({ cell, text }, index) => {
      const width = Math.max(1, colWidths[index] - cellChrome[index]);
      const { lines, height } = layoutWithLines(cell, width, lineHeight);
      rowHeight = Math.max(rowHeight, height);
      return { text, lines: lines.map((line) => line.text) };
    });
    content += rowHeight + 2 * TABLE_CELL_PAD_Y;
    return cells;
  });
  const height =
    reserveHeight({ content, border: TABLE_BORDER, borderLines: rows.length + 1 }) +
    (tableWidth > available ? TABLE_SCROLLBAR_SIZE : 0);

  return {
    kind: 'table',
    id: block.id,
    top: blockTop,
    height,
    contentWidth: tableWidth,
    colWidths,
    tableWidth,
    header,
    rows: body,
  };
}
