/**
 * A reference reader for the subset of csh/tcsh word syntax that `quoteArg(value, 'csh')`
 * emits, used by tests to check the encoding where no csh is installed. It splits a line into
 * words and throws on anything outside that subset, so a line it accepts is one csh reads as
 * plain words.
 *
 * Rules (tcsh(1), "Lexical structure" and "Quoting"):
 * - Outside quotes, blanks separate words and `\c` is the literal character c; a word that
 *   starts with a bare `=` (a directory-stack entry) is outside the subset.
 * - Inside single quotes every character is literal, except that `\!` is `!` and `\` + newline
 *   is a newline.
 */
export class CshWordsError extends Error {
  override readonly name = 'CshWordsError';
}

const SPECIAL_OUTSIDE_QUOTES = new Set(Array.from('"$`!*?[]{}~<>|&;()#\n\r'));

export function readCshWords(line: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  // Code points, as csh reads them: no surrogate half is ever a separator or a quote.
  const characters = Array.from(line);
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (character === ' ' || character === '\t') {
      if (word !== null) words.push(word);
      word = null;
      continue;
    }
    if (word === null && character === '=') throw new CshWordsError('unmodelled leading =');
    word ??= '';
    if (character === '\\') {
      const next = characters[(index += 1)];
      if (next === undefined || next === '\n') throw new CshWordsError('backslash at line end');
      word += next;
      continue;
    }
    if (character === "'") {
      for (;;) {
        const inner = characters[(index += 1)];
        if (inner === undefined) throw new CshWordsError('unterminated quote');
        if (inner === "'") break;
        if (inner === '\n' || inner === '!') {
          throw new CshWordsError(`unmodelled character ${JSON.stringify(inner)}`);
        }
        if (inner === '\\') {
          const escaped = characters[index + 1];
          if (escaped === '!' || escaped === '\n') {
            word += escaped;
            index += 1;
            continue;
          }
        }
        word += inner;
      }
      continue;
    }
    if (SPECIAL_OUTSIDE_QUOTES.has(character)) {
      throw new CshWordsError(`unmodelled character ${JSON.stringify(character)}`);
    }
    word += character;
  }
  if (word !== null) words.push(word);
  return words;
}
