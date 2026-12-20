// Properties of stripMarkdown: over a markdown-heavy alphabet it equals the regex pipeline its
// scanners document as their reference, and the result is one line with no outer whitespace.
// No past fix is claimed here (the linear-growth fix 22e106fd45 is covered by the fixed growth
// shapes in strip-markdown.test.ts).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { stripMarkdown } from './strip-markdown';

/**
 * The regex pipeline stripMarkdown's scanners document as their reference ("Same result as
 * `text.replace(...)`"). Quadratic on some inputs, so only short inputs are compared.
 */
const referenceStripMarkdown = (text: string): string =>
  text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`{3}[\s\S]*?`{3}/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/^\s*>\s+/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\n+/g, ' ')
    .trim();

const markdownUnit = fc.constantFrom(
  ...'[]()!#`*~->+.1a \t\n\r  '.split(''),
  '![',
  '](',
  '**',
  '~~',
  '```',
  '10.',
  ' \n',
  '[a]',
  '[]',
  '(u)',
  '()'
);

describe('stripMarkdown properties', () => {
  it('for every input over a markdown alphabet, the result equals the regex reference', () => {
    fc.assert(
      fc.property(fc.string({ unit: markdownUnit, maxLength: 40 }), (text) => {
        expect(stripMarkdown(text)).toBe(referenceStripMarkdown(text));
      })
    );
  });

  it('for every input over a markdown alphabet, the result has no newline and no outer space', () => {
    fc.assert(
      fc.property(fc.string({ unit: markdownUnit, maxLength: 40 }), (text) => {
        const result = stripMarkdown(text);
        expect(result).not.toContain('\n');
        expect(result).toBe(result.trim());
      })
    );
  });
});
