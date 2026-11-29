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

  it('separates adjacent table cells', () => {
    expect(stripHtml('<table><tr><td>First</td><td>Second</td></tr></table>')).toBe('First Second');
  });

  it('keeps words of a realistic description with a heading, list and table apart', () => {
    expect(
      stripHtml(
        '<h2>Steps to reproduce</h2><ol><li>Open <b>Settings</b></li><li>Click <code>Save</code></li></ol><table><thead><tr><th>Field</th><th>Value</th></tr></thead><tbody><tr><td>Browser</td><td>Firefox 128</td></tr><tr><td>Plan</td><td>Pro</td></tr></tbody></table><p>Expected: un<em>changed</em> settings.</p>'
      )
    ).toBe(
      'Steps to reproduce Open Settings Click Save Field Value Browser Firefox 128 Plan Pro Expected: unchanged settings.'
    );
  });
});
