export interface CsvParseResult {
  rows: string[][];
  truncatedRows: number;
  truncatedColumns: number;
}

export const MAX_PREVIEW_ROWS = 1000;
export const MAX_PREVIEW_COLUMNS = 100;

/**
 * Where the parser is inside a field. Only a quote at the start of a field
 * (after optional spaces or tabs) opens a quoted field; a quote anywhere else
 * is literal text, so values like `12"` do not swallow the rest of the row.
 */
type FieldState = 'start' | 'unquoted' | 'quoted';

export function parseCsv(rawContent: string): CsvParseResult {
  // Excel writes UTF-8 CSV with a byte order mark; it is not part of the first field.
  const content = rawContent.startsWith('\uFEFF') ? rawContent.slice(1) : rawContent;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let state: FieldState = 'start';
  let sawQuote = false;
  let truncatedColumns = 0;
  let truncatedRows = 0;

  const pushCell = () => {
    if (row.length < MAX_PREVIEW_COLUMNS) {
      row.push(cell);
    } else {
      truncatedColumns += 1;
    }
    cell = '';
    state = 'start';
    sawQuote = false;
  };
  const pushRow = () => {
    pushCell();
    if (rows.length < MAX_PREVIEW_ROWS) {
      rows.push(row);
    } else {
      truncatedRows += 1;
    }
    row = [];
  };

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    if (state === 'quoted') {
      if (char === '"') {
        if (content[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          state = 'unquoted';
        }
      } else {
        cell += char;
      }
    } else if (char === '"' && state === 'start') {
      sawQuote = true;
      state = 'quoted';
    } else if (char === ',') {
      pushCell();
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && content[index + 1] === '\n') index += 1;
      pushRow();
    } else {
      cell += char;
      if (state === 'start' && char !== ' ' && char !== '\t') state = 'unquoted';
    }
  }

  if (sawQuote || cell.length > 0 || row.length > 0 || content.endsWith(',')) {
    pushRow();
  }

  return { rows, truncatedRows, truncatedColumns };
}
