/**
 * Plain-text helpers for HTML that arrives from the network (issue trackers, catalog pages).
 *
 * Both functions make a single left-to-right pass over the input and never rescan their own
 * output, so a decoded `&amp;lt;` stays the literal text `&lt;` and removing one tag can never
 * assemble another. The result is plain text: callers must still escape it for whatever sink
 * they write it to (HTML, markdown, XML-ish prompt blocks).
 *
 * Only semicolon-terminated character references are decoded, on purpose. HTML parsers also
 * decode some legacy references without a semicolon (`&amp` in text), but guessing where those
 * end changes ordinary text such as `&copy2024` or URLs with `&lang=`; leaving them literal is the
 * conservative choice for text we did not author.
 */

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
};

const ENTITY_PATTERN = /&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,8})|([a-zA-Z][a-zA-Z0-9]{0,31}));/g;
const ENTITY_AT = /&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,8})|([a-zA-Z][a-zA-Z0-9]{0,31}));/y;

const BREAK_BEFORE_TAGS = new Set(['br']);
const BREAK_AFTER_CLOSING_TAGS = new Set([
  'p',
  'div',
  'li',
  'tr',
  'pre',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);
// Other block-level elements: they start and end on their own line (without doubling breaks).
const BLOCK_TAGS = new Set([
  ...BREAK_AFTER_CLOSING_TAGS,
  'address',
  'article',
  'aside',
  'caption',
  'dd',
  'details',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hr',
  'main',
  'nav',
  'ol',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'ul',
]);
// Table cells after the first on a row are separated by a tab.
const CELL_TAGS = new Set(['td', 'th']);
const RAW_TEXT_TAGS = new Set(['script', 'style']);

function fromCodePoint(codePoint: number): string {
  if (
    !Number.isFinite(codePoint) ||
    codePoint === 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return '\ufffd';
  }
  return String.fromCodePoint(codePoint);
}

function decodeEntityMatch(
  match: string,
  decimal: string | undefined,
  hex: string | undefined,
  name: string | undefined
): string {
  if (decimal !== undefined) return fromCodePoint(Number.parseInt(decimal, 10));
  if (hex !== undefined) return fromCodePoint(Number.parseInt(hex, 16));
  if (name !== undefined && Object.hasOwn(NAMED_ENTITIES, name)) return NAMED_ENTITIES[name];
  return match;
}

/**
 * Decode HTML character references (`&amp;`, `&lt;`, `&#39;`, `&#x27;`, …) in one pass.
 * Unknown named references are left untouched.
 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(ENTITY_PATTERN, decodeEntityMatch);
}

function isAsciiLetter(char: string | undefined): boolean {
  return char !== undefined && /^[a-zA-Z]$/.test(char);
}

function isTagNameChar(char: string | undefined): boolean {
  return char !== undefined && /^[a-zA-Z0-9-]$/.test(char);
}

/** Index just past the `>` that closes the tag opened at `start`, or `html.length` at EOF. */
function findTagEnd(html: string, start: number): number {
  let index = start;
  while (index < html.length) {
    const char = html[index];
    if (char === '>') return index + 1;
    if (char === '=') {
      index += 1;
      while (index < html.length && /\s/.test(html[index])) index += 1;
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, index + 1);
        if (close === -1) return html.length;
        index = close + 1;
        continue;
      }
      continue;
    }
    index += 1;
  }
  return html.length;
}

function findCommentEnd(html: string, start: number): number {
  const bodyStart = start + 4;
  if (html.startsWith('>', bodyStart)) return bodyStart + 1;
  if (html.startsWith('->', bodyStart)) return bodyStart + 2;
  const close = html.indexOf('-->', bodyStart);
  return close === -1 ? html.length : close + 3;
}

function findRawTextEnd(html: string, start: number, tagName: string): number {
  const closing = new RegExp(`</${tagName}(?=[\\s/>]|$)`, 'gi');
  closing.lastIndex = start;
  const match = closing.exec(html);
  return match ? match.index : html.length;
}

function lastChar(out: string[]): string | undefined {
  const chunk = out[out.length - 1];
  return chunk === undefined ? undefined : chunk[chunk.length - 1];
}

export type HtmlToTextOptions = {
  /** Replace non-breaking spaces with ordinary spaces. Defaults to true. */
  normalizeNbsp?: boolean;
};

/**
 * Convert an HTML fragment to plain text: tags and comments are dropped, block elements and `<br>`
 * start a new line, table cells on a row are separated by tabs, inline elements (`b`, `span`,
 * `a`, `code`, …) add nothing, `<script>`/`<style>` bodies are dropped, and character references
 * are decoded. A `<` that does not start a tag is kept as text, as browsers do.
 */
export function htmlToText(html: string, options: HtmlToTextOptions = {}): string {
  const normalizeNbsp = options.normalizeNbsp ?? true;
  const out: string[] = [];
  let index = 0;
  // Cells opened on the current table row, so each cell after the first gets a tab even when
  // the cell before it is empty or ends in whitespace.
  let cellsInRow = 0;
  // Counts of the rows that enclose a nested table, restored when it closes.
  const outerCellCounts: number[] = [];

  while (index < html.length) {
    const char = html[index];

    if (char === '&') {
      ENTITY_AT.lastIndex = index;
      const match = ENTITY_AT.exec(html);
      if (match) {
        out.push(decodeEntityMatch(match[0], match[1], match[2], match[3]));
        index += match[0].length;
      } else {
        out.push('&');
        index += 1;
      }
      continue;
    }

    if (char === '<') {
      if (html.startsWith('<!--', index)) {
        index = findCommentEnd(html, index);
        continue;
      }
      const next = html[index + 1];
      if (next === '!' || next === '?') {
        const close = html.indexOf('>', index + 2);
        index = close === -1 ? html.length : close + 1;
        continue;
      }
      const closing = next === '/';
      const nameStart = closing ? index + 2 : index + 1;
      if (isAsciiLetter(html[nameStart])) {
        let nameEnd = nameStart;
        while (isTagNameChar(html[nameEnd])) nameEnd += 1;
        const tagName = html.slice(nameStart, nameEnd).toLowerCase();
        index = findTagEnd(html, nameEnd);
        const last = lastChar(out);
        if (!closing && BREAK_BEFORE_TAGS.has(tagName)) out.push('\n');
        else if (closing && BREAK_AFTER_CLOSING_TAGS.has(tagName)) out.push('\n');
        else if (BLOCK_TAGS.has(tagName) && last !== undefined && last !== '\n') out.push('\n');
        else if (!closing && CELL_TAGS.has(tagName) && cellsInRow > 0) out.push('\t');
        if (tagName === 'table' && !closing) {
          outerCellCounts.push(cellsInRow);
          cellsInRow = 0;
        } else if (tagName === 'table') cellsInRow = outerCellCounts.pop() ?? 0;
        else if (tagName === 'tr') cellsInRow = 0;
        else if (!closing && CELL_TAGS.has(tagName)) cellsInRow += 1;
        if (!closing && RAW_TEXT_TAGS.has(tagName)) {
          index = findRawTextEnd(html, index, tagName);
        }
        continue;
      }
      out.push('<');
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < html.length && html[end] !== '<' && html[end] !== '&') end += 1;
    out.push(html.slice(index, end));
    index = end;
  }

  const text = out.join('');
  return normalizeNbsp ? text.replace(/\u00a0/g, ' ') : text;
}
