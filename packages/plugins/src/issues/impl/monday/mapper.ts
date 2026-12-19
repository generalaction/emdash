import { ColumnType } from '@mondaydotcomorg/api';
import type { IssueData, IssueDetail } from '../../types';
import type { MondayBoard, MondayColumnValue, MondayItem } from './queries';

export function toIssueData(item: MondayItem, board: Pick<MondayBoard, 'url'>): IssueData {
  const boardUrl = board.url.replace(/\/+$/, '');
  return {
    identifier: item.id,
    title: item.name,
    url: `${boardUrl}/pulses/${item.id}`,
    description: extractDescription(item.column_values),
    updatedAt: item.updated_at ?? undefined,
  };
}

export function toIssueDetail(
  item: MondayItem,
  board: Pick<MondayBoard, 'url'>,
  context: string | undefined,
  description: string | undefined
): IssueDetail {
  return {
    ...toIssueData(item, board),
    description,
    context,
  };
}

export function extractDescription(columnValues: MondayColumnValue[]): string | undefined {
  for (const column of columnValues) {
    if (column.type !== ColumnType.LongText && column.type !== ColumnType.Text) continue;
    const text = column.text?.trim();
    if (text) return text;
  }
  return undefined;
}
