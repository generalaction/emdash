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

const target = fc.oneof(
  path.map((p) => ({ kind: 'working-tree' as const, group: 'disk' as const, path: p })),
  fc
    .tuple(path, fc.integer({ min: 1, max: 99 }))
    .map(([p, n]) => ({ kind: 'pr' as const, prNumber: n, baseOid: 'b', headOid: 'h', path: p }))
);

const comment = fc
  .record({ target, lineNumber: fc.integer({ min: 1, max: 500 }), content: text })
  .map((c): LineCommentLike => ({ ...c, filePath: c.target.path }));

describe('formatCommentsForAgent', () => {
  it('keeps every comment as literal text inside well-formed XML', () => {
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
          const targets = Array.from(docXml.getElementsByTagName('target'));
          // A target is identified by every field of it, worked out here rather than by the code under test.
          const keys = new Set(
            comments.map((c) =>
              JSON.stringify(Object.entries(c.target!).sort(([a], [b]) => a.localeCompare(b)))
            )
          );
          expect(targets).toHaveLength(keys.size);
          const read = targets.flatMap((t) =>
            Array.from(t.getElementsByTagName('comment')).map((c) => ({
              path: t.getAttribute('path'),
              line: Number(c.getAttribute('line')),
              content: c.textContent,
            }))
          );
          const sortKey = (c: { path: string | null; line: number; content: string | null }) =>
            JSON.stringify([c.path, c.line, c.content]);
          expect(read.map(sortKey).sort()).toEqual(
            comments
              .map((c) => sortKey({ path: c.target!.path, line: c.lineNumber, content: c.content }))
              .sort()
          );
        }
      )
    );
  });
});
