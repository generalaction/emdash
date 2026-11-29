/**
 * Linear-time trimming of a run of matching characters at the ends of a string.
 *
 * End-anchored patterns such as `/\/+$/` or `/^[-_]+|[-_]+$/g` look like trims but are
 * quadratic on some JavaScript engines: the regex engine retries the suffix from every
 * character of a long run and fails at the end anchor each time. These helpers scan from
 * the ends instead. Characters are compared one UTF-16 code unit at a time, which matches
 * a character class of BMP characters in a regex with or without the `u` flag.
 */
export type CharacterTest = (character: string) => boolean;

/** Removes the longest prefix whose characters all match. Same as `/^[…]+/` replaced with ''. */
export function trimStartWhile(value: string, matches: CharacterTest): string {
  let start = 0;
  while (start < value.length && matches(value[start]!)) start += 1;
  return start === 0 ? value : value.slice(start);
}

/** Removes the longest suffix whose characters all match. Same as `/[…]+$/` replaced with ''. */
export function trimEndWhile(value: string, matches: CharacterTest): string {
  let end = value.length;
  while (end > 0 && matches(value[end - 1]!)) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Removes matching characters from both ends. Same as `/^[…]+|[…]+$/g` replaced with '',
 * or a start trim followed by an end trim.
 */
export function trimWhile(value: string, matches: CharacterTest): string {
  return trimEndWhile(trimStartWhile(value, matches), matches);
}

/** Builds a {@link CharacterTest} for a fixed set of characters, e.g. `'/\\'`. */
export function isOneOf(characters: string): CharacterTest {
  return (character) => characters.includes(character);
}
