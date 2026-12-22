const FENCE_RE = /([ \t]*)(`{3,}|~{3,})/y;
const TICKS_RE = /`+/y;

const isEscaped = (value: string, index: number) => {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
};

const findClosingDelimiter = (value: string, delimiter: string, start: number) => {
  for (let index = start; index < value.length; index += 1) {
    if (value.startsWith(delimiter, index) && !isEscaped(value, index)) {
      return index;
    }
  }
  return -1;
};

/**
 * Memoises findClosingDelimiter per delimiter. Without it every unclosed `\(`, `\[` or `$$`
 * rescans to the end of the message, which is quadratic. A search from `from` that found
 * `found` (or nothing) answers any later start in `[from, found]` (or any later start).
 */
const createClosingDelimiterFinder = (value: string) => {
  const searches = new Map<string, { from: number; found: number }>();
  return (delimiter: string, start: number) => {
    const previous = searches.get(delimiter);
    if (previous && previous.from <= start && (previous.found === -1 || previous.found >= start)) {
      return previous.found;
    }
    const found = findClosingDelimiter(value, delimiter, start);
    searches.set(delimiter, { from: start, found });
    return found;
  };
};

/**
 * Returns the length of the longest backtick run starting at or after a position, so a
 * code-span opener can tell whether a closer exists without scanning the rest of the
 * message. Built on first use, in one pass from the end.
 */
const createTickRunIndex = (value: string) => {
  let longestFrom: Int32Array | null = null;
  return (position: number) => {
    if (!longestFrom) {
      longestFrom = new Int32Array(value.length + 1);
      let run = 0;
      for (let index = value.length - 1; index >= 0; index -= 1) {
        run = value[index] === '`' ? run + 1 : 0;
        longestFrom[index] = Math.max(run, longestFrom[index + 1]!);
      }
    }
    return longestFrom[position]!;
  };
};

/**
 * Removes trailing whitespace from the output built so far. The output is kept in parts
 * because trimming one accumulated string flattens and copies all of it for every display
 * block, which is quadratic in the number of blocks.
 */
const trimEndParts = (parts: string[]) => {
  while (parts.length > 0) {
    const trimmed = parts[parts.length - 1]!.trimEnd();
    if (trimmed.length > 0) {
      parts[parts.length - 1] = trimmed;
      return;
    }
    parts.pop();
  }
};

const appendDisplayMath = (parts: string[], value: string) => {
  trimEndParts(parts);
  const prefix = parts.length > 0 ? '\n' : '';
  parts.push(`${prefix}$$\n${value.trim()}\n$$\n`);
};

/**
 * remark-math only handles dollar delimiters; normalize LaTeX-style \(...\)
 * and \[...\] to $...$ and $$...$$ before parsing. Skips code spans and
 * fenced code blocks.
 */
export const normalizeLatexDelimiters = (content: string) => {
  // Text that passes through unchanged is copied as one slice when the next rewrite (or
  // the end) is reached, so only rewritten math adds separate parts.
  const parts: string[] = [];
  let copied = 0;
  const copyUpTo = (end: number) => {
    if (end > copied) parts.push(content.slice(copied, end));
  };
  const findClosing = createClosingDelimiterFinder(content);
  const longestTickRunFrom = createTickRunIndex(content);
  let index = 0;
  let inFence = false;
  let fenceMarker = '';

  while (index < content.length) {
    const atLineStart = index === 0 || content[index - 1] === '\n';

    if (atLineStart) {
      FENCE_RE.lastIndex = index;
      const fenceMatch = FENCE_RE.exec(content);
      if (fenceMatch) {
        const marker = fenceMatch[2]!;
        if (!inFence) {
          inFence = true;
          fenceMarker = marker;
        } else if (marker[0] === fenceMarker[0] && marker.length >= fenceMarker.length) {
          let closeEnd = index + fenceMatch[0].length;
          while (
            closeEnd < content.length &&
            (content[closeEnd] === ' ' || content[closeEnd] === '\t')
          ) {
            closeEnd += 1;
          }
          const isClosingFence =
            closeEnd === content.length || content[closeEnd] === '\n' || content[closeEnd] === '\r';
          if (isClosingFence) {
            inFence = false;
            fenceMarker = '';
          }
          index = closeEnd;
          continue;
        }
      }
    }

    if (inFence) {
      index += 1;
      continue;
    }

    if (content[index] === '`') {
      TICKS_RE.lastIndex = index;
      const runEnd = index + TICKS_RE.exec(content)![0].length;
      // A code span closes with a run as long as its opener. An opener with no closer falls
      // back one backtick at a time, retrying each shorter suffix of the run, so the span
      // that matches uses the longest run that also occurs later. Finding that length up
      // front avoids rescanning the message from every backtick of a long unclosed run.
      const length = Math.min(runEnd - index, longestTickRunFrom(runEnd));
      if (length === 0) {
        index = runEnd;
        continue;
      }
      const start = runEnd - length;
      index = content.indexOf(content.slice(start, runEnd), runEnd) + length;
      continue;
    }

    if (content.startsWith('$$', index) && !isEscaped(content, index)) {
      const closing = findClosing('$$', index + 2);
      if (closing !== -1) {
        copyUpTo(index);
        appendDisplayMath(parts, content.slice(index + 2, closing));
        index = closing + 2;
        copied = index;
        continue;
      }
    }

    const delimiter = content.startsWith('\\[', index)
      ? { open: '\\[', close: '\\]', display: true }
      : content.startsWith('\\(', index)
        ? { open: '\\(', close: '\\)', display: false }
        : null;

    if (delimiter) {
      const closing = findClosing(delimiter.close, index + delimiter.open.length);
      if (closing !== -1) {
        const inner = content.slice(index + delimiter.open.length, closing).trim();
        copyUpTo(index);
        if (delimiter.display) appendDisplayMath(parts, inner);
        else parts.push(`$${inner}$`);
        index = closing + delimiter.close.length;
        copied = index;
        continue;
      }
    }

    index += 1;
  }
  copyUpTo(content.length);

  return parts.join('');
};
