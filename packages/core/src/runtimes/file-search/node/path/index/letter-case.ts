import { portableRelativePathBasename, type PortableRelativePath } from '#primitives/path/api';

/** Letters with a second case, grouped by a key every form of one letter shares. */
let letterGroups: Map<string, string[]> | undefined;
const otherCases = new Map<string, string[]>();

/**
 * The other single code points that spell `letter` on a host that ignores letter case. Some
 * letters have more than one: `σ` is also `Σ` and `ς`. A form only counts when Unicode folds it
 * to the same letter, which leaves out the `I` that the dotless `ı` upper-cases to.
 */
export function otherLetterCases(letter: string): string[] {
  let others = otherCases.get(letter);
  if (others) return others;
  const sameLetter = new RegExp(`^\\u{${letter.codePointAt(0)?.toString(16)}}$`, 'iu');
  others = (groupedLetters().get(groupKey(letter)) ?? []).filter(
    (other) => other !== letter && sameLetter.test(other)
  );
  otherCases.set(letter, others);
  return others;
}

function groupKey(letter: string): string {
  return letter.toUpperCase().toLowerCase();
}

/**
 * No case mapping leads from `σ` to `ς`, so the forms of a letter are found by going through
 * every letter once. The planes past U+1FFFF hold no letters with a second case.
 */
function groupedLetters(): Map<string, string[]> {
  if (letterGroups) return letterGroups;
  letterGroups = new Map();
  for (let codePoint = 0; codePoint <= 0x1ffff; codePoint += 1) {
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
    const letter = String.fromCodePoint(codePoint);
    const key = groupKey(letter);
    if (key === letter && letter.toUpperCase() === letter) continue;
    const group = letterGroups.get(key);
    if (group) group.push(letter);
    else letterGroups.set(key, [letter]);
  }
  return letterGroups;
}

/** `path` with one letter of its last segment in another case; null when it has no such letter. */
export function respellLetterCase(path: PortableRelativePath): PortableRelativePath | null {
  const name = portableRelativePathBasename(path);
  const letters = Array.from(name);
  const index = letters.findIndex((letter) => otherLetterCases(letter).length > 0);
  if (index < 0) return null;
  letters[index] = otherLetterCases(letters[index])[0];
  return `${path.slice(0, path.length - name.length)}${letters.join('')}` as PortableRelativePath;
}
