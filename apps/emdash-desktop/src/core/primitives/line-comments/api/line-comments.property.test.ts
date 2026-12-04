/**
 * Property test for review comments handed to an agent.
 *
 * Law: for every set of draft comments (any file paths and comment text, including quotes,
 * `<`, `>`, `&`, and text that looks like the closing tags), `formatCommentsForAgent` yields
 * well-formed XML with one <target> per distinct comment target, whose attributes and
 * <comment> texts read back as exactly the paths, line numbers and comment text given: comment
 * text is always literal text, never markup.
 *
 * Guards:
 * - 3df375207c Fix draft comment diff scoping (#2136): comment text and paths are XML-escaped.
 */
import fc from 'fast-check';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { formatCommentsForAgent, type LineCommentLike } from './line-comments';

const { DOMParser } = new JSDOM('').window;

const hostile = fc.constantFrom(
  '</comment>',
  '</target>',
  '</user_comments>',
  '<b>',
  '"',
  "'",
  '&amp;',
  '&',
  ']]>'
);
const text = fc
  .array(fc.oneof(fc.string({ unit: 'grapheme', maxLength: 5 }), hostile), { maxLength: 4 })
  .map((parts) => parts.join(''))
  // XML 1.0 cannot carry most control characters at all; agents never receive them from the editor.
  .filter((t) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/.test(t));
const path = fc.oneof(
  fc.constantFrom('src/a.ts', 'a "b".ts', 'x<y>.ts', 'q&r.ts'),
  text.filter((t) => t.length > 0)
);

const oid = fc.stringMatching(/^[0-9a-f]{4,8}$/);
const target = fc.oneof(
  fc
    .tuple(path, fc.constantFrom('disk' as const, 'staged' as const))
    .map(([p, group]) => ({ kind: 'working-tree' as const, group, path: p })),
  fc.tuple(path, fc.integer({ min: 1, max: 99 }), oid, oid).map(([p, n, baseOid, headOid]) => ({
    kind: 'pr' as const,
    prNumber: n,
    baseOid,
    headOid,
    path: p,
  }))
);

const comment = fc
  .record({ target, lineNumber: fc.integer({ min: 1, max: 500 }), content: text })
  .map((c): LineCommentLike => ({ ...c, filePath: c.target.path }));

/** A target's XML attributes as strings, worked out from the generated target. */
function expectedAttributes(t: NonNullable<LineCommentLike['target']>): Record<string, string> {
  return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, String(v)]));
}

const byKey = (entries: Array<[string, string]>) => entries.sort(([a], [b]) => a.localeCompare(b));
const byLine = (a: [number, string], b: [number, string]) =>
  a[0] - b[0] || a[1].localeCompare(b[1]);

describe('formatCommentsForAgent', () => {
  it('keeps every target and comment as literal text inside well-formed XML', () => {
    fc.assert(
      fc.property(
        fc.array(comment, { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        (comments, intro) => {
          const out = formatCommentsForAgent(
            comments.map((c) => ({ ...c })),
            { includeIntro: intro }
          );
          const xml = out.slice(out.indexOf('<user_comments>'));
          const docXml = new DOMParser().parseFromString(xml, 'text/xml');
          expect(docXml.getElementsByTagName('parsererror')).toHaveLength(0);

          // Expected: one target per distinct generated target, with all of its attributes and
          // all of its comments.
          const expected = new Map<string, Array<[number, string]>>();
          for (const c of comments) {
            const key = JSON.stringify(byKey(Object.entries(expectedAttributes(c.target!))));
            expected.set(key, [...(expected.get(key) ?? []), [c.lineNumber, c.content]]);
          }

          const read = new Map<string, Array<[number, string]>>();
          for (const t of Array.from(docXml.getElementsByTagName('target'))) {
            const attributes = Array.from(t.attributes).map((a): [string, string] => [
              a.name,
              a.value,
            ]);
            const key = JSON.stringify(byKey(attributes));
            expect(read.has(key)).toBe(false);
            read.set(
              key,
              Array.from(t.getElementsByTagName('comment')).map((c): [number, string] => [
                Number(c.getAttribute('line')),
                c.textContent ?? '',
              ])
            );
          }

          expect([...read.keys()].sort()).toEqual([...expected.keys()].sort());
          for (const [key, list] of expected) {
            expect([...read.get(key)!].sort(byLine)).toEqual([...list].sort(byLine));
          }
        }
      )
    );
  });
});
