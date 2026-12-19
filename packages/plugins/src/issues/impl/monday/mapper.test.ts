import { ColumnType } from '@mondaydotcomorg/api';
import { describe, expect, it } from 'vitest';
import { extractDescription, toIssueData } from './mapper';
import type { MondayColumnValue, MondayItem } from './queries';

describe('monday mapper', () => {
  it('skips empty and whitespace-only text columns when extracting description', () => {
    const columns: MondayColumnValue[] = [
      { id: 'notes', type: ColumnType.Text, text: '' },
      { id: 'summary', type: ColumnType.LongText, text: '   ' },
      { id: 'details', type: ColumnType.LongText, text: '  Investigate timeout  ' },
    ];

    expect(extractDescription(columns)).toBe('Investigate timeout');
  });

  it('returns undefined when all text columns are empty or whitespace-only', () => {
    const columns: MondayColumnValue[] = [
      { id: 'summary', type: ColumnType.LongText, text: '  \n\t ' },
      { id: 'notes', type: ColumnType.Text, text: null },
    ];

    expect(extractDescription(columns)).toBeUndefined();
  });

  it('strips trailing slashes from board.url when building pulse URL', () => {
    const item: MondayItem = {
      id: '987654',
      name: 'Deploy worker',
      updated_at: '2026-01-01T00:00:00Z',
      column_values: [{ id: 'details', type: ColumnType.LongText, text: 'Details' }],
    };

    const issue = toIssueData(item, { url: 'https://org.monday.com/boards/123///' });
    expect(issue.url).toBe('https://org.monday.com/boards/123/pulses/987654');
  });
});
