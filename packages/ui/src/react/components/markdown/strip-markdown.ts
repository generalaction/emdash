const WHITESPACE = /\s/;
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);

const isWhitespace = (character: string | undefined) =>
  character !== undefined && WHITESPACE.test(character);

/**
 * Returns the first index of `character` at or after `from`. Calls must pass non-decreasing
 * `from` values; each answer is reused until the scan passes it, so a whole pass is linear.
 */
function createForwardFinder(text: string, character: string): (from: number) => number {
  let searchedFrom = Number.POSITIVE_INFINITY;
  let found = -1;
  return (from) => {
    if (searchedFrom > from || (found !== -1 && found < from)) {
      searchedFrom = from;
      found = text.indexOf(character, from);
    }
    return found;
  };
}

/**
 * Same result as `text.replace(/!\[([^\]]*)\]\([^)]+\)/g, '')` (image) or
 * `text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')` (link). Those regexes rescan to the end of
 * the text from every unclosed `[` or `](`, which is quadratic; each candidate here has one
 * possible match (the first `]`, then the first `)`), found in amortised constant time.
 */
function replaceLinks(text: string, kind: 'image' | 'link'): string {
  const open = kind === 'image' ? '![' : '[';
  const minLabelLength = kind === 'image' ? 0 : 1;
  const nextCloseBracket = createForwardFinder(text, ']');
  const nextCloseParen = createForwardFinder(text, ')');
  let result = '';
  let copied = 0;
  let index = text.indexOf(open);
  while (index !== -1) {
    const labelStart = index + open.length;
    const labelEnd = nextCloseBracket(labelStart);
    if (labelEnd !== -1 && labelEnd - labelStart >= minLabelLength && text[labelEnd + 1] === '(') {
      const targetEnd = nextCloseParen(labelEnd + 2);
      if (targetEnd > labelEnd + 2) {
        result += text.slice(copied, index);
        if (kind === 'link') result += text.slice(labelStart, labelEnd);
        copied = targetEnd + 1;
        index = text.indexOf(open, copied);
        continue;
      }
    }
    index = text.indexOf(open, index + 1);
  }
  return result + text.slice(copied);
}

/**
 * Same result as `text.replace(/^\s*<marker>\s+/gm, '')`. `\s` also matches newlines, so the
 * regex rescans a whitespace run from every line start inside it, which is quadratic. Every
 * line start in one run reaches the same marker position, so its result is computed once.
 * `markerEnd` returns the index just past a marker starting at `at`, or -1.
 */
function stripLinePrefixes(text: string, markerEnd: (at: number) => number): string {
  let runFrom = 0;
  let runEnd = -1;
  const skipWhitespace = (from: number) => {
    if (from < runFrom || from > runEnd) {
      runFrom = from;
      runEnd = from;
      while (isWhitespace(text[runEnd])) runEnd += 1;
    }
    return runEnd;
  };

  let testedAt = -1;
  let testedMatchEnd = -1;
  const prefixEnd = (at: number) => {
    if (at !== testedAt) {
      testedAt = at;
      const end = markerEnd(at);
      testedMatchEnd = end !== -1 && isWhitespace(text[end]) ? skipWhitespace(end) : -1;
    }
    return testedMatchEnd;
  };

  let result = '';
  let copied = 0;
  let index = 0;
  while (index < text.length) {
    if (index === 0 || LINE_TERMINATORS.has(text[index - 1]!)) {
      const matchEnd = prefixEnd(skipWhitespace(index));
      if (matchEnd !== -1) {
        result += text.slice(copied, index);
        copied = matchEnd;
        index = matchEnd;
        continue;
      }
    }
    index += 1;
  }
  return result + text.slice(copied);
}

const bulletMarkerEnd = (text: string) => (at: number) =>
  text[at] === '-' || text[at] === '*' || text[at] === '+' ? at + 1 : -1;

const orderedMarkerEnd = (text: string) => (at: number) => {
  let end = at;
  while (end < text.length && text[end]! >= '0' && text[end]! <= '9') end += 1;
  return end > at && text[end] === '.' ? end + 1 : -1;
};

const quoteMarkerEnd = (text: string) => (at: number) => (text[at] === '>' ? at + 1 : -1);

// ATX headings are 1-6 '#' at the start of a line; a '#' anywhere else (C#, F#,
// issue references) is literal text, and 7+ hashes are not a heading.
const headingMarkerEnd = (text: string) => (at: number) => {
  let end = at;
  while (end < text.length && text[end] === '#') end += 1;
  return end - at >= 1 && end - at <= 6 ? end : -1;
};

/**
 * Strips markdown syntax to one line of plain text for compact previews such as issue
 * descriptions, which come from issue trackers and can be written by anyone.
 */
export function stripMarkdown(text: string): string {
  let value = replaceLinks(text, 'image');
  value = replaceLinks(value, 'link')
    .replace(/`{3}[\s\S]*?`{3}/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1');
  value = stripLinePrefixes(value, bulletMarkerEnd(value));
  value = stripLinePrefixes(value, orderedMarkerEnd(value));
  value = stripLinePrefixes(value, quoteMarkerEnd(value));
  value = stripLinePrefixes(value, headingMarkerEnd(value));
  return value.replace(/\n+/g, ' ').trim();
}
