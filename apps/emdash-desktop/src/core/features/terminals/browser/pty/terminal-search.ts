import { columnMapForLine } from './terminal-cell-columns';

export interface TerminalSearchBufferLineLike {
  isWrapped?: boolean;
  /** The terminal width in cells. */
  length?: number;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface TerminalSearchBufferLike {
  length: number;
  getLine(index: number): TerminalSearchBufferLineLike | undefined;
}

/** A match in cells: `length` runs on over the end of each row it wraps past. */
export interface TerminalSearchMatch {
  row: number;
  col: number;
  length: number;
}

interface PhysicalLineSegment {
  row: number;
  startIndex: number;
  line: TerminalSearchBufferLineLike;
}

interface LogicalLine {
  text: string;
  segments: PhysicalLineSegment[];
}

function buildLogicalLines(buffer: TerminalSearchBufferLike): LogicalLine[] {
  const logicalLines: LogicalLine[] = [];
  let current: LogicalLine | null = null;

  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    if (!line) continue;

    const text = line.translateToString(false);
    if (!current || !line.isWrapped) {
      if (current) logicalLines.push(current);
      current = { text: '', segments: [] };
    }

    current.segments.push({
      row: index,
      startIndex: current.text.length,
      line,
    });
    current.text += text;
  }

  if (current) logicalLines.push(current);

  return logicalLines;
}

function resolveMatch(
  segments: PhysicalLineSegment[],
  startIndex: number,
  length: number
): TerminalSearchMatch {
  const first = segmentIndexAt(segments, startIndex);
  const last = segmentIndexAt(segments, startIndex + length - 1);
  const segment = segments[first];
  if (!segment) return { row: 0, col: 0, length };

  const columnFor = columnMapForLine(segment.line);
  const col = columnFor(startIndex - segment.startIndex) - 1;
  let end: number;
  if (first === last) {
    // One past the match: the column the next character starts at.
    end = columnFor(startIndex + length - segment.startIndex) - 1;
  } else {
    end = 0;
    for (const { line } of segments.slice(first, last)) {
      end += line.length ?? line.translateToString(false).length;
    }
    const lastSegment = segments[last]!;
    end += columnMapForLine(lastSegment.line)(startIndex + length - lastSegment.startIndex) - 1;
  }
  return { row: segment.row, col, length: end - col };
}

function segmentIndexAt(segments: PhysicalLineSegment[], index: number): number {
  for (let at = segments.length - 1; at > 0; at -= 1) {
    if (index >= segments[at]!.startIndex) return at;
  }
  return 0;
}

export function collectTerminalSearchMatches(
  buffer: TerminalSearchBufferLike,
  query: string
): TerminalSearchMatch[] {
  if (!query) return [];

  const normalizedQuery = query.toLocaleLowerCase();
  if (!normalizedQuery) return [];

  const matches: TerminalSearchMatch[] = [];
  const logicalLines = buildLogicalLines(buffer);

  for (const logicalLine of logicalLines) {
    const haystack = logicalLine.text.toLocaleLowerCase();
    let fromIndex = 0;

    while (fromIndex <= haystack.length - normalizedQuery.length) {
      const matchIndex = haystack.indexOf(normalizedQuery, fromIndex);
      if (matchIndex === -1) break;

      matches.push(resolveMatch(logicalLine.segments, matchIndex, query.length));

      fromIndex = matchIndex + Math.max(1, normalizedQuery.length);
    }
  }

  return matches;
}

function compareMatchPosition(left: TerminalSearchMatch, right: TerminalSearchMatch): number {
  if (left.row !== right.row) return left.row - right.row;
  if (left.col !== right.col) return left.col - right.col;
  return left.length - right.length;
}

function findExactCurrentMatchIndex(
  matches: TerminalSearchMatch[],
  currentMatch: TerminalSearchMatch | null
): number {
  if (!currentMatch) return -1;

  return matches.findIndex(
    (candidate) =>
      candidate.row === currentMatch.row &&
      candidate.col === currentMatch.col &&
      candidate.length === currentMatch.length
  );
}

export function getNextTerminalSearchIndex(
  matches: TerminalSearchMatch[],
  currentMatch: TerminalSearchMatch | null,
  direction: 'next' | 'prev'
): number {
  if (matches.length === 0) return -1;

  const currentMatchIndex = findExactCurrentMatchIndex(matches, currentMatch);
  if (currentMatchIndex === -1 && currentMatch) {
    if (direction === 'prev') {
      for (let index = matches.length - 1; index >= 0; index -= 1) {
        if (compareMatchPosition(matches[index], currentMatch) < 0) {
          return index;
        }
      }
      return matches.length - 1;
    }

    const nextIndex = matches.findIndex(
      (candidate) => compareMatchPosition(candidate, currentMatch) > 0
    );
    return nextIndex === -1 ? 0 : nextIndex;
  }

  if (currentMatchIndex === -1) {
    return direction === 'prev' ? matches.length - 1 : 0;
  }

  if (direction === 'prev') {
    return currentMatchIndex === 0 ? matches.length - 1 : currentMatchIndex - 1;
  }

  return currentMatchIndex === matches.length - 1 ? 0 : currentMatchIndex + 1;
}
