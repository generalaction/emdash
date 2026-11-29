import { describe, expect, it } from 'vitest';
import { stripHtml } from './mapper';

describe('plane stripHtml', () => {
  it('decodes entities once and keeps escaped markup literal', () => {
    expect(stripHtml('<p>Fish &amp; chips &lt;3</p>')).toBe('Fish & chips <3');
    expect(stripHtml('<p>Use &amp;lt;b&amp;gt;</p>')).toBe('Use &lt;b&gt;');
  });

  it('does not leave fragments of tags with > in attributes or comments', () => {
    expect(stripHtml('<p data-x="a>b">text</p><!-- a > b -->')).toBe('text');
  });

  it('keeps inline text together and collapses block whitespace', () => {
    expect(stripHtml('<p>foo<strong>bar</strong></p><p>Grüße 日本語</p>')).toBe(
      'foobar Grüße 日本語'
    );
  });

  it('returns null for empty input', () => {
    expect(stripHtml(null)).toBeNull();
    expect(stripHtml('<p></p>')).toBeNull();
  });
});
