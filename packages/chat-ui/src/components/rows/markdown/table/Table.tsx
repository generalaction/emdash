/**
 * Table — Solid component rendering a TableLaidOut block.
 *
 * Renders the wrapped lines produced by layoutTable to match the reserved height.
 *
 * Pretext-measured column widths are projected through <colgroup> and fixed
 * table layout. Cells wrap at those widths and wide tables scroll only when
 * the minimum column widths exceed the lane.
 *
 * Each cell receives a native `title` attribute so the full content is
 * accessible on hover via the browser tooltip.
 *
 * Geometry-coupled rules (cell padding, font-size, line-height) stay alongside
 * the layout constants so the virtualizer's reserved height matches the DOM.
 */

import { BlockFrame } from '@components/engine/block-frame';
import type { TableLaidOut } from '@core/layout/layout-types';
import { For, Index } from 'solid-js';
import { tableScroll, tdCell, tdCellLastRow, thCell } from './table-visual.css';
import { pchatTable, tableCellLine } from './table.css';

export type TableProps = {
  block: TableLaidOut;
};

export function Table(props: TableProps) {
  return (
    <BlockFrame layout={props.block}>
      <div class={tableScroll}>
        <table
          class={pchatTable}
          style={{ width: `${props.block.tableWidth}px`, 'table-layout': 'fixed' }}
        >
          <colgroup>
            <Index each={props.block.colWidths}>
              {(width) => <col style={{ width: `${width()}px` }} />}
            </Index>
          </colgroup>
          <thead>
            <tr>
              <Index each={props.block.header}>
                {(cell) => (
                  <th scope="col" class={thCell} title={cell().text}>
                    <For
                      each={cell().lines}
                      fallback={<span class={tableCellLine} aria-hidden="true" />}
                    >
                      {(line) => <span class={tableCellLine}>{line}</span>}
                    </For>
                  </th>
                )}
              </Index>
            </tr>
          </thead>
          <tbody>
            <Index each={props.block.rows}>
              {(row, i) => (
                <tr>
                  <Index each={row()}>
                    {(cell) => (
                      <td
                        class={`${tdCell}${i === props.block.rows.length - 1 ? ` ${tdCellLastRow}` : ''}`}
                        title={cell().text}
                      >
                        <For
                          each={cell().lines}
                          fallback={<span class={tableCellLine} aria-hidden="true" />}
                        >
                          {(line) => <span class={tableCellLine}>{line}</span>}
                        </For>
                      </td>
                    )}
                  </Index>
                </tr>
              )}
            </Index>
          </tbody>
        </table>
      </div>
    </BlockFrame>
  );
}
