const TRAILING_URL_CHARS = new Set([',', '.', '!', '?', ';', ':', "'", '"', '<', '>', '}']);
const URL_CONTINUATION_CHARS_PATTERN = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;

export function normalizeTerminalHttpUrl(value: string): string {
  let url = value.trim();
  url = joinMultilineUrl(url);
  url = trimTrailingText(url);

  return trimTrailingUrlPunctuation(url);
}

/**
 * Closing brackets can belong to the URL, e.g. an IPv6 host, so only unmatched ones are
 * trimmed, together with any punctuation they expose. Bracket balances are counted once and
 * updated as characters are removed; recounting the URL for every removed bracket, or
 * trimming with an end-anchored regex, is quadratic on a long run of `)` or `.`.
 */
function trimTrailingUrlPunctuation(url: string): string {
  let parenBalance = 0;
  let bracketBalance = 0;
  for (const char of url) {
    if (char === '(') parenBalance += 1;
    else if (char === ')') parenBalance -= 1;
    else if (char === '[') bracketBalance += 1;
    else if (char === ']') bracketBalance -= 1;
  }

  let end = url.length;
  let previous: number;
  do {
    previous = end;
    while (end > 0 && TRAILING_URL_CHARS.has(url[end - 1]!)) end -= 1;
    if (url[end - 1] === ')' && parenBalance < 0) {
      end -= 1;
      parenBalance += 1;
    } else if (url[end - 1] === ']' && bracketBalance < 0) {
      end -= 1;
      bracketBalance += 1;
    }
  } while (end !== previous);

  return url.slice(0, end);
}

function joinMultilineUrl(value: string): string {
  return value.replace(/\r?\n[ \t]*/g, (lineBreak, offset) => {
    const previousChar = value[offset - 1];
    const nextChar = value[offset + lineBreak.length];
    if (!previousChar || !nextChar || !URL_CONTINUATION_CHARS_PATTERN.test(nextChar)) {
      return lineBreak;
    }

    const hasIndent = /[ \t]$/.test(lineBreak);
    const breaksUrlSegment = /[-._~:/?#[\]@!$&'()*+,;=%]/.test(previousChar);
    const startsIndentedLabel = /^[A-Za-z][A-Za-z0-9_-]*:/.test(
      value.slice(offset + lineBreak.length)
    );

    if (hasIndent && !breaksUrlSegment && startsIndentedLabel) {
      return lineBreak;
    }

    return hasIndent || breaksUrlSegment ? '' : lineBreak;
  });
}

function trimTrailingText(value: string): string {
  const trailingTextIndex = value.search(/[ \t\r\n]/);
  return trailingTextIndex === -1 ? value : value.slice(0, trailingTextIndex);
}
