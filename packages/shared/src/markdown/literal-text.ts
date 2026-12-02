/**
 * Wrap untrusted plain text in a fenced code block so Markdown renderers show it verbatim.
 *
 * Inside a fenced block CommonMark recognises no links, images, autolinks, emphasis, headings,
 * lists, HTML or character references, and the app's LaTeX delimiter normalisation skips fenced
 * code. The fence is one backtick longer than the longest backtick run in `text`, so no line of
 * the text can close it early.
 *
 * Backslash-escaping punctuation is not used because the app's Markdown component rewrites
 * `\(…\)` and `\[…\]` into math before parsing, so escaped parentheses and brackets would render
 * as KaTeX.
 */
export function toLiteralMarkdownBlock(text: string): string {
  let longestRun = 2;
  for (const match of text.matchAll(/`+/g)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  const fence = '`'.repeat(longestRun + 1);
  return `${fence}text\n${text}\n${fence}`;
}
