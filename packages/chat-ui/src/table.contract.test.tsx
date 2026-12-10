/**
 * Browser contracts for Markdown table overflow.
 *
 * These assertions need Chromium because they compare the table's rendered
 * cell widths with the horizontal scroll viewport.
 */

import {
  TABLE_BORDER,
  TABLE_CELL_PAD_Y,
  TABLE_SCROLLBAR_SIZE,
} from '@components/rows/markdown/table/geometry';
import { DEFAULT_THEME } from '@core/theme';
import { afterEach, describe, expect, it } from 'vitest';
import { createChatContext } from '@/chat-context';
import { createChatView } from '@/chat-view';
import type { TranscriptTurn } from '@/model';
import { createChatState } from '@/state/chat-state';

const nextPaint = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function mountTable(
  markdown: string,
  width = 800
): {
  host: HTMLElement;
  context: ReturnType<typeof createChatContext>;
} {
  const context = createChatContext({ theme: DEFAULT_THEME });
  const state = createChatState(context);
  state.transcript.history.seed([
    {
      id: 'turn-1',
      seq: 0,
      initiator: 'agent',
      items: [
        {
          kind: 'message',
          id: 'message-1',
          seq: 0,
          role: 'assistant',
          text: markdown,
        },
      ],
    },
  ]);

  const host = document.createElement('div');
  host.style.cssText = `position:fixed;top:0;left:0;width:${width}px;height:500px;`;
  document.body.appendChild(host);
  const view = createChatView({ context, state, parent: host });

  cleanups.push(() => {
    view.dispose();
    state.dispose();
    context.dispose();
    host.remove();
  });
  return { host, context };
}

async function waitForFontMeasurement(
  context: ReturnType<typeof createChatContext>
): Promise<void> {
  for (let frame = 0; frame < 20; frame++) {
    if (context.measureEpoch() > 0) {
      await nextPaint();
      return;
    }
    await nextPaint();
  }
  throw new Error('Chat font measurement epoch did not settle');
}

describe('Markdown table overflow', () => {
  it('keeps the table and fitted widths steady while rows stream, then fits the finished content', async () => {
    const context = createChatContext({ theme: DEFAULT_THEME });
    const state = createChatState(context);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;top:0;left:0;width:440px;height:520px;';
    document.body.appendChild(host);
    const view = createChatView({ context, state, parent: host });
    cleanups.push(() => {
      view.dispose();
      state.dispose();
      context.dispose();
      host.remove();
    });

    const stream = (text: string) => {
      const turn: TranscriptTurn = {
        id: 'streaming-table',
        seq: 0,
        initiator: 'agent',
        items: [{ kind: 'message', id: 'table-reply', seq: 0, role: 'assistant', text }],
      };
      state.transcript.activeTurn.set(turn);
    };
    const widths = (table: HTMLTableElement) =>
      Array.from(table.querySelectorAll('col'), (column) => column.style.width);
    const firstChunk = '| Option | Evaluation |\n| --- | --- |\n| Standard | Basic |\n| Extended |';
    const fullTable =
      firstChunk +
      ' Adds reporting, audit exports, and fine-grained permissions for every workspace |' +
      '\n| Enterprise | Includes all controls |';

    stream(firstChunk);
    await waitForFontMeasurement(context);
    const table = host.querySelector('table')!;
    const originalWidths = widths(table);
    const firstRow = table.tBodies[0].rows[0];
    const changingCell = table.tBodies[0].rows[1].cells[1];

    stream(fullTable);
    await expect.poll(() => host.querySelector('table')?.rows.length).toBe(4);
    expect(host.querySelector('table')).toBe(table);
    expect(table.tBodies[0].rows[0]).toBe(firstRow);
    expect(table.tBodies[0].rows[1].cells[1]).toBe(changingCell);
    expect(changingCell.title).toContain('fine-grained permissions');
    expect(widths(table)).toEqual(originalWidths);
    expect(table.parentElement!.offsetHeight).toBe(table.offsetHeight + 2 * TABLE_BORDER);

    host.style.width = '500px';
    await expect.poll(() => widths(table)).not.toEqual(originalWidths);
    const resizedWidths = widths(table);

    stream(fullTable + '\n\nThe table is complete.');
    await expect.poll(() => widths(table)).not.toEqual(resizedWidths);
    expect(host.querySelector('table')).toBe(table);
    expect(table.tBodies[0].rows[0]).toBe(firstRow);
    expect(table.parentElement!.offsetHeight).toBe(table.offsetHeight + 2 * TABLE_BORDER);
  });

  it('fills the message width without a scrollbar when the content fits', async () => {
    const { host, context } = mountTable(
      ['| Name | Type |', '| --- | --- |', '| fontSize | number |', '| theme | string |'].join('\n')
    );
    await waitForFontMeasurement(context);

    const table = host.querySelector('table');
    const scrollViewport = table?.parentElement;
    expect(table).not.toBeNull();
    expect(scrollViewport).not.toBeNull();
    expect(scrollViewport!.scrollWidth).toBe(scrollViewport!.clientWidth);
    expect(table!.offsetWidth).toBe(scrollViewport!.clientWidth);
    expect(scrollViewport!.offsetHeight).toBe(table!.offsetHeight + 2 * TABLE_BORDER);
  });

  it('wraps prose cells within the chat width and reserves their full height', async () => {
    const { host, context } = mountTable(
      [
        '| Bird | Typical habitat | Diet | Flight ability | Notable attributes |',
        '| --- | --- | --- | --- | --- |',
        '| Bald eagle | Lakes, rivers, and coastal regions | Fish and small mammals | Strong flier | Excellent long-distance vision |',
        '| Emperor penguin | Antarctic sea ice and surrounding waters | Fish, squid, and crustaceans | Flightless | Survives extreme Antarctic winters |',
        '| Hummingbird | Forests, gardens, and meadows | Nectar and insects | Can hover and fly backward | Exceptionally rapid wingbeats |',
        '| Ostrich | African savannas and open woodlands | Plants, seeds, and insects | Flightless | Largest and fastest-running bird |',
      ].join('\n')
    );
    await waitForFontMeasurement(context);

    const table = host.querySelector('table');
    const scrollViewport = table?.parentElement;
    expect(table).not.toBeNull();
    expect(scrollViewport).not.toBeNull();
    expect(scrollViewport!.scrollWidth).toBe(scrollViewport!.clientWidth);
    expect(scrollViewport!.offsetHeight).toBe(table!.offsetHeight + 2 * TABLE_BORDER);
    expect(table!.rows[1].offsetHeight).toBeGreaterThan(
      DEFAULT_THEME.fonts.body.lineHeight + 2 * TABLE_CELL_PAD_Y + TABLE_BORDER
    );
    expect(table!.style.tableLayout).toBe('fixed');

    const projectedWidth = Array.from(table!.querySelectorAll('col')).reduce(
      (sum, column) => sum + Number.parseFloat(column.style.width),
      0
    );
    expect(table!.offsetWidth).toBe(projectedWidth);

    for (const cell of table!.querySelectorAll<HTMLElement>('th, td')) {
      expect(cell.scrollWidth, cell.textContent ?? '').toBeLessThanOrEqual(cell.clientWidth);
    }

    expect(scrollViewport!.scrollLeft).toBe(0);
  });

  it('wraps long identifiers in a narrow chat and reflows when the pane gets wider', async () => {
    const identifier = 'workspace/src/' + 'reallyLongIdentifier'.repeat(8) + '.tsx';
    const { host, context } = mountTable(
      [
        '| Component | File |',
        '| --- | --- |',
        `| Renderer | ${identifier} |`,
        '',
        'The next paragraph stays below the table.',
      ].join('\n'),
      360
    );
    await waitForFontMeasurement(context);

    const table = host.querySelector('table')!;
    const viewport = table.parentElement!;
    expect(viewport.scrollWidth).toBe(viewport.clientWidth);
    const cell = table.rows[1].cells[1];
    expect(cell.textContent).toBe(identifier);
    expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth);
    expect(viewport.clientHeight).toBe(table.offsetHeight);

    const rowHeight = table.rows[1].offsetHeight;
    host.style.width = '800px';
    await expect.poll(() => table.rows[1].offsetHeight).toBeLessThan(rowHeight);
    expect(viewport.scrollWidth).toBe(viewport.clientWidth);
    expect(viewport.clientHeight).toBe(table.offsetHeight);
  });

  it('fits the height reserved for mixed prose and long tokens in narrow cells', async () => {
    const { host, context } = mountTable(
      [
        '| First column | Description of the table | Other column |',
        '| --- | --- | --- |',
        `| row | Many words after ${'A'.repeat(60)} long boundary | value |`,
        '| row | Mixed 日本語 with emoji 🙂 and /some-long/path/to-a-file.ts | value |',
      ].join('\n'),
      300
    );
    await waitForFontMeasurement(context);

    const table = host.querySelector('table')!;
    const viewport = table.parentElement!;
    expect(viewport.clientHeight).toBeGreaterThanOrEqual(table.offsetHeight);
    expect(viewport.scrollHeight).toBe(viewport.clientHeight);
    const reservedHeight = viewport.clientHeight;
    host.style.width = '800px';
    await expect.poll(() => viewport.clientHeight).toBeLessThan(reservedHeight);
    expect(viewport.scrollHeight).toBe(viewport.clientHeight);
  });

  it('scrolls only the table when its minimum column widths exceed the chat lane', async () => {
    const columns = Array.from({ length: 10 }, (_, i) => `Column ${i + 1}`);
    const { host, context } = mountTable(
      [
        `| ${columns.join(' | ')} |`,
        `| ${columns.map(() => '---').join(' | ')} |`,
        `| ${columns.map(() => 'Descriptive value for this column').join(' | ')} |`,
      ].join('\n'),
      360
    );
    await waitForFontMeasurement(context);

    const table = host.querySelector('table')!;
    const viewport = table.parentElement!;
    expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth);
    expect(viewport.offsetHeight).toBe(
      table.offsetHeight + 2 * TABLE_BORDER + TABLE_SCROLLBAR_SIZE
    );
    expect(viewport.clientHeight).toBeGreaterThanOrEqual(table.offsetHeight);
    const chat = host.querySelector('[data-chat-scroll]')!;
    expect(chat.scrollWidth).toBe(chat.clientWidth);

    viewport.scrollLeft = viewport.scrollWidth;
    expect(viewport.scrollLeft).toBeGreaterThan(0);
    expect(table.rows[1].cells[9].getBoundingClientRect().right).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().right
    );
  });

  it('preserves full line height for rows with only empty cells', async () => {
    const { host, context } = mountTable(
      ['| A | B |', '| --- | --- |', '| a | b |', '| | |', '| x | y |'].join('\n'),
      480
    );
    await waitForFontMeasurement(context);

    const table = host.querySelector('table')!;
    const filledRow = table.rows[1];
    const emptyRow = table.rows[2];
    expect(emptyRow.getBoundingClientRect().height).toBeCloseTo(
      filledRow.getBoundingClientRect().height,
      1
    );
    expect(table.parentElement!.clientHeight).toBeGreaterThanOrEqual(table.offsetHeight);
  });
});
