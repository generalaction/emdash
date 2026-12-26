import type { ILink } from '@xterm/xterm';
import { columnMapForLine, lineFillsWidth } from './terminal-cell-columns';

// Route folders such as `[id]`, `[[...slug]]` and `(auth)` are part of a path.
const PATH_NAME = '(?:[\\w\\-.@]|\\[{1,2}[\\w\\-.@]+\\]{1,2}|\\([\\w\\-.@]+\\))+';
// Lookbehind on `:` keeps URLs (`https://...`) with WebLinksAddon. The lookahead keeps a log tag
// such as `[vite]` out of the path after it.
const FILE_PATH_PATTERN = `(?<![\\w\\-./@:])(?:~/|/|\\.{1,2}/|(?=[\\w\\-.@]))(?:${PATH_NAME}/)+${PATH_NAME}\\.[a-zA-Z][a-zA-Z0-9]{0,9}\\b`;
const ROUTE_FOLDER_PATTERN = /(?<=\/)(?:\[{1,2}[\w\-.@]+\]{1,2}|\([\w\-.@]+\))/g;
const URL_PROTOCOL_PATTERN = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const MAX_WRAPPED_LINE_LENGTH = 4096;

export type BufferLineLike = {
  isWrapped: boolean;
  translateToString(trimRight?: boolean): string;
};

export type BufferLike = {
  getLine(index: number): BufferLineLike | undefined;
};

export type FileLinkMatch = {
  range: ILink['range'];
  text: string;
  isExternal: boolean;
};

/** Rows of the buffer read as one text. */
export type LogicalLine = {
  startBufferIndex: number;
  lineTexts: string[];
  /** Per row, the 1-based cell column of an offset in that row's `lineTexts` entry. */
  columnForOffsetOnLine: Array<(offset: number) => number>;
  text: string;
};

export function findFileLinks(buffer: BufferLike, bufferLineNumber: number): FileLinkMatch[] {
  const logicalLine = getWrappedLogicalLine(buffer, bufferLineNumber - 1);
  if (!logicalLine || !logicalLine.text || logicalLine.text.indexOf('/') === -1) {
    return [];
  }

  const links: FileLinkMatch[] = [];
  // Fresh regex per call — module-level /g state isn't safe across reentrancy.
  const regex = new RegExp(FILE_PATH_PATTERN, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(logicalLine.text)) !== null) {
    const matched = match[0];
    const startOffset = match.index;
    if (isEmbeddedInUrl(logicalLine.text, startOffset)) continue;
    const endOffset = startOffset + matched.length;
    const range = mapOffsetRangeToBufferRange(logicalLine, startOffset, endOffset);
    if (!range) continue;

    const visibleRanges = mapOffsetRangeToVisibleBufferRanges(logicalLine, startOffset, endOffset);
    const linkRanges = shouldUseVisibleRanges(visibleRanges) ? visibleRanges : [range];
    for (const linkRange of linkRanges) {
      if (!rangeContainsBufferLine(linkRange, bufferLineNumber)) continue;
      links.push({
        range: linkRange,
        text: matched,
        isExternal: matched.startsWith('~/') || matched.startsWith('/'),
      });
    }
  }
  return links;
}

function isEmbeddedInUrl(text: string, startCol: number): boolean {
  const prefix = text.slice(0, startCol);
  const tokenStart = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('\t'), -1) + 1;
  return URL_PROTOCOL_PATTERN.test(prefix.slice(tokenStart));
}

function getWrappedLogicalLine(buffer: BufferLike, bufferIndex: number): LogicalLine | null {
  const line = buffer.getLine(bufferIndex);
  if (!line) return null;

  let startBufferIndex = bufferIndex;
  while (startBufferIndex > 0 && buffer.getLine(startBufferIndex)?.isWrapped) {
    startBufferIndex -= 1;
  }

  const lineTexts: string[] = [];
  const columnForOffsetOnLine: Array<(offset: number) => number> = [];
  let currentIndex = startBufferIndex;
  let totalLength = 0;
  while (true) {
    const currentLine = buffer.getLine(currentIndex);
    if (!currentLine) break;

    const text = currentLine.translateToString(true);
    lineTexts.push(text);
    columnForOffsetOnLine.push(columnMapForLine(currentLine));
    totalLength += text.length;
    if (totalLength > MAX_WRAPPED_LINE_LENGTH) return null;

    const nextLine = buffer.getLine(currentIndex + 1);
    if (!nextLine?.isWrapped) break;
    currentIndex += 1;
  }

  return expandHardLineBreakPathContinuations(buffer, {
    startBufferIndex,
    lineTexts,
    columnForOffsetOnLine,
    text: lineTexts.join(''),
  });
}

function expandHardLineBreakPathContinuations(
  buffer: BufferLike,
  logicalLine: LogicalLine
): LogicalLine {
  let expanded = logicalLine;
  const firstLine = expanded.lineTexts[0];
  const previousBufferLine = buffer.getLine(expanded.startBufferIndex - 1);
  const previousLine = previousBufferLine?.isWrapped
    ? undefined
    : previousBufferLine?.translateToString(true);
  // A program that breaks a path at the terminal's edge fills the row. A shorter row, such as one
  // of a list of paths, ends where its own text ends.
  if (
    firstLine !== undefined &&
    previousBufferLine !== undefined &&
    previousLine !== undefined &&
    lineFillsWidth(previousBufferLine) &&
    continuesPath(previousLine, firstLine)
  ) {
    expanded = {
      startBufferIndex: expanded.startBufferIndex - 1,
      lineTexts: [
        previousLine,
        trimPathContinuationStart(firstLine),
        ...expanded.lineTexts.slice(1),
      ],
      columnForOffsetOnLine: [
        columnMapForLine(previousBufferLine),
        skipOffsets(expanded.columnForOffsetOnLine[0], countLeadingWhitespace(firstLine)),
        ...expanded.columnForOffsetOnLine.slice(1),
      ],
      text: '',
    };
    expanded.text = expanded.lineTexts.join('');
  }

  const lastLineIndex = expanded.startBufferIndex + expanded.lineTexts.length - 1;
  const lastBufferLine = buffer.getLine(lastLineIndex);
  const nextBufferLine = buffer.getLine(lastLineIndex + 1);
  const nextLine = nextBufferLine?.translateToString(true);
  if (
    lastBufferLine !== undefined &&
    nextBufferLine !== undefined &&
    nextLine !== undefined &&
    lineFillsWidth(lastBufferLine) &&
    continuesPath(expanded.text, nextLine)
  ) {
    const trimmedNextLine = trimPathContinuationStart(nextLine);
    expanded = {
      startBufferIndex: expanded.startBufferIndex,
      lineTexts: [...expanded.lineTexts, trimmedNextLine],
      columnForOffsetOnLine: [
        ...expanded.columnForOffsetOnLine,
        skipOffsets(columnMapForLine(nextBufferLine), countLeadingWhitespace(nextLine)),
      ],
      text: expanded.text + trimmedNextLine,
    };
  }

  return expanded.text.length > MAX_WRAPPED_LINE_LENGTH ? logicalLine : expanded;
}

function skipOffsets(
  columnForOffset: ((offset: number) => number) | undefined,
  skipped: number
): (offset: number) => number {
  return (offset) => columnForOffset?.(offset + skipped) ?? offset + skipped + 1;
}

function continuesPath(previous: string, next: string): boolean {
  // Read a route folder as a plain name, also when the break is inside it.
  const joined = (previous + trimPathContinuationStart(next)).replace(
    ROUTE_FOLDER_PATTERN,
    (folder) => '_'.repeat(folder.length)
  );
  return (
    endsWithPathContinuation(joined.slice(0, previous.length)) &&
    startsWithPathContinuation(joined.slice(previous.length))
  );
}

function endsWithPathContinuation(text: string): boolean {
  const fragment = trailingToken(text);
  return fragment.includes('/') && !isEmbeddedInUrl(text, text.length - fragment.length);
}

function startsWithPathContinuation(text: string): boolean {
  return /^[\w.\-@]+(?:\/|[\w.\-@]*\.[a-zA-Z][a-zA-Z0-9]{0,9}\b)/.test(text);
}

function trimPathContinuationStart(text: string): string {
  return text.slice(countLeadingWhitespace(text));
}

function countLeadingWhitespace(text: string): number {
  return text.length - text.trimStart().length;
}

function trailingToken(text: string): string {
  const match = /[^\s([{"'`<]+$/.exec(text);
  return match?.[0] ?? '';
}

export function mapOffsetRangeToBufferRange(
  logicalLine: LogicalLine,
  startOffset: number,
  endOffset: number
): ILink['range'] | null {
  const start = mapOffsetToBufferPosition(logicalLine, startOffset);
  const end = mapOffsetToBufferPosition(logicalLine, endOffset - 1);
  if (!start || !end) return null;
  return { start, end };
}

function mapOffsetRangeToVisibleBufferRanges(
  logicalLine: LogicalLine,
  startOffset: number,
  endOffset: number
): ILink['range'][] {
  const ranges: ILink['range'][] = [];
  let lineStartOffset = 0;
  for (let lineIndex = 0; lineIndex < logicalLine.lineTexts.length; lineIndex += 1) {
    const lineLength = logicalLine.lineTexts[lineIndex]?.length ?? 0;
    const lineEndOffset = lineStartOffset + lineLength;
    const segmentStartOffset = Math.max(startOffset, lineStartOffset);
    const segmentEndOffset = Math.min(endOffset, lineEndOffset);
    if (segmentStartOffset < segmentEndOffset) {
      const columnFor = skipOffsets(logicalLine.columnForOffsetOnLine[lineIndex], 0);
      const y = logicalLine.startBufferIndex + lineIndex + 1;
      ranges.push({
        start: {
          x: columnFor(segmentStartOffset - lineStartOffset),
          y,
        },
        end: {
          x: columnFor(segmentEndOffset - lineStartOffset - 1),
          y,
        },
      });
    }
    lineStartOffset = lineEndOffset;
  }
  return ranges;
}

function shouldUseVisibleRanges(ranges: ILink['range'][]): boolean {
  return ranges.some((range, index) => index > 0 && range.start.x > 1);
}

function rangeContainsBufferLine(range: ILink['range'], bufferLineNumber: number): boolean {
  return range.start.y <= bufferLineNumber && range.end.y >= bufferLineNumber;
}

function mapOffsetToBufferPosition(
  logicalLine: LogicalLine,
  offset: number
): ILink['range']['start'] | null {
  let remaining = offset;
  for (let lineIndex = 0; lineIndex < logicalLine.lineTexts.length; lineIndex += 1) {
    const lineLength = logicalLine.lineTexts[lineIndex]?.length ?? 0;
    if (remaining < lineLength) {
      return {
        x: logicalLine.columnForOffsetOnLine[lineIndex]?.(remaining) ?? remaining + 1,
        y: logicalLine.startBufferIndex + lineIndex + 1,
      };
    }
    remaining -= lineLength;
  }
  return null;
}
