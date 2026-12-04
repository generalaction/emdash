/**
 * Property tests for SKILL.md frontmatter.
 *
 * Laws:
 * 1. Block scalars: for every list of description lines and every indentation, a literal
 *    (`|`, `|-`, `|+`) block parses to the lines joined by newlines and a folded (`>`, `>-`,
 *    `>+`) block to the lines joined by spaces, never to the block indicator itself; keys after
 *    the block are still read.
 * 2. Round trip: for every skill name and single-line description (quotes, backslashes, colons,
 *    `#`, unicode), `parseFrontmatter(generateSkillMd(name, description))` gives them back.
 *
 * Guards:
 * - 4866485293 fix: parse skill frontmatter block descriptions (#2189): a `description: |-`
 *   block was shown as the description "|-".
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { generateSkillMd, parseFrontmatter } from './validation';

// A description line: visible text without leading/trailing spaces or line breaks.
const word = fc
  .string({ unit: 'grapheme', minLength: 1, maxLength: 8 })
  .filter((w) => !/\s/.test(w));
const line = fc.array(word, { minLength: 1, maxLength: 4 }).map((ws) => ws.join(' '));

describe('parseFrontmatter', () => {
  it('reads literal and folded block descriptions', () => {
    fc.assert(
      fc.property(
        fc.array(line, { minLength: 1, maxLength: 4 }),
        fc.constantFrom('|', '|-', '|+', '>', '>-', '>+'),
        fc.integer({ min: 1, max: 4 }),
        (lines, indicator, indent) => {
          const pad = ' '.repeat(indent);
          const content = [
            '---',
            'name: my-skill',
            `description: ${indicator}`,
            ...lines.map((l) => pad + l),
            'license: MIT',
            '---',
            'body',
          ].join('\n');
          const { frontmatter, body } = parseFrontmatter(content);
          const joined = indicator.startsWith('|') ? lines.join('\n') : lines.join(' ');
          expect(frontmatter.description).toBe(joined);
          expect(frontmatter.name).toBe('my-skill');
          expect(frontmatter.license).toBe('MIT');
          expect(body).toBe('body');
        }
      )
    );
  });

  it('round-trips names and single-line descriptions written by generateSkillMd', () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,20}$/),
        fc.string({ unit: 'grapheme', maxLength: 30 }).filter((d) => !/[\r\n]/.test(d)),
        (name, description) => {
          const { frontmatter } = parseFrontmatter(generateSkillMd(name, description));
          expect(frontmatter.name).toBe(name);
          expect(frontmatter.description).toBe(description);
        }
      )
    );
  });
});
