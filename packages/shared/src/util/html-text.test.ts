import { describe, expect, it } from 'vitest';
import { decodeHtmlEntities, htmlToText } from './html-text';

describe('decodeHtmlEntities', () => {
  it('decodes each reference exactly once', () => {
    expect(decodeHtmlEntities('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
    expect(decodeHtmlEntities('&amp;amp;')).toBe('&amp;');
    expect(decodeHtmlEntities('&amp;#39;')).toBe('&#39;');
    expect(decodeHtmlEntities('&amp;quot;')).toBe('&quot;');
  });

  it('decodes named, decimal, and hex references', () => {
    expect(
      decodeHtmlEntities('Fish &amp; chips &lt;3 &quot;yum&quot; it&#39;s &#x27;ok&#x27;')
    ).toBe("Fish & chips <3 \"yum\" it's 'ok'");
    expect(decodeHtmlEntities('&#x1F600; &#233;t&eacute; &hellip;')).toBe('😀 ét&eacute; …');
  });

  it('leaves unknown or malformed references alone and replaces invalid code points', () => {
    expect(decodeHtmlEntities('&unknown; & &amp &#; &#xZZ;')).toBe('&unknown; & &amp &#; &#xZZ;');
    expect(decodeHtmlEntities('&#0;&#xD800;&#x110000;')).toBe('\ufffd\ufffd\ufffd');
    expect(decodeHtmlEntities('&constructor; &toString;')).toBe('&constructor; &toString;');
  });

  it('keeps plain and non-ASCII text intact', () => {
    expect(decodeHtmlEntities('Grüße, 日本語, a < b && c > d')).toBe(
      'Grüße, 日本語, a < b && c > d'
    );
  });
});

describe('htmlToText', () => {
  it('does not double-decode escaped markup', () => {
    expect(htmlToText('<p>Use &amp;lt;script&amp;gt; tags</p>')).toBe('Use &lt;script&gt; tags\n');
    expect(htmlToText('<p>&amp;lt;img src=x onerror=alert(1)&amp;gt;</p>')).toBe(
      '&lt;img src=x onerror=alert(1)&gt;\n'
    );
  });

  it('decodes escaped text that merely looks like markup as text', () => {
    expect(htmlToText('<p>&lt;img src=x onerror=alert(1)&gt;</p>')).toBe(
      '<img src=x onerror=alert(1)>\n'
    );
  });

  it('cannot assemble a new tag by removing one', () => {
    expect(htmlToText('<scr<script>ipt>alert(1)</script>')).toBe('ipt>alert(1)');
    expect(htmlToText('<<b>script>alert(1)<</b>/script>')).toBe('<script>alert(1)</script>');
  });

  it('handles comments, including nested-looking and unterminated ones', () => {
    expect(htmlToText('<!-- a > b --><p>hi</p>')).toBe('hi\n');
    expect(htmlToText('<!--<!-- -->x-->')).toBe('x-->');
    expect(htmlToText('a<!-->b<!--->c')).toBe('abc');
    expect(htmlToText('a<!-- never closed <script>alert(1)</script>')).toBe('a');
  });

  it('respects quoted attribute values containing >', () => {
    expect(htmlToText('<p title="a>b" data-x=\'c>d\'>text</p>')).toBe('text\n');
    expect(htmlToText('<a href = "x>y">link</a>')).toBe('link');
  });

  it('drops unterminated tags at the end of input', () => {
    expect(htmlToText('<p>x</p><img src=x onerror=alert(1)//')).toBe('x\n');
    expect(htmlToText('<p title="never closed>text')).toBe('');
  });

  it('drops script and style bodies', () => {
    expect(htmlToText('a<script>if (x < 1) alert("</p>")</script>b')).toBe('ab');
    expect(htmlToText('a<STYLE>p { color: red }</style >b')).toBe('ab');
    expect(htmlToText('a<script>never closed')).toBe('a');
  });

  it('keeps angle brackets in prose that are not tags', () => {
    expect(htmlToText('<p>a < b and 3<4, x<-y, <3</p>')).toBe('a < b and 3<4, x<-y, <3\n');
  });

  it('keeps code blocks and non-ASCII text intact', () => {
    expect(
      htmlToText(
        '<pre><code>if (a &lt; b &amp;&amp; c &gt; d) {\n  return "ok";\n}</code></pre><p>Grüße 日本語 😀</p>'
      )
    ).toBe('if (a < b && c > d) {\n  return "ok";\n}\nGrüße 日本語 😀\n');
  });

  it('turns br and block ends into line breaks and nbsp into spaces', () => {
    expect(htmlToText('<p>one<br>two<br/>three<BR /></p><ul><li>a</li><li>b</li></ul>')).toBe(
      'one\ntwo\nthree\n\na\nb\n'
    );
    expect(htmlToText('a&nbsp;b c')).toBe('a b c');
    expect(htmlToText('a&nbsp;b', { normalizeNbsp: false })).toBe('a\u00a0b');
  });

  it('ignores doctype and processing instructions', () => {
    expect(htmlToText('<!DOCTYPE html><?xml version="1.0"?><p>x</p>')).toBe('x\n');
  });

  it('handles long adversarial runs without dropping or duplicating text', () => {
    expect(htmlToText('<a ' + '"'.repeat(50_000) + '=' + "'".repeat(50_000))).toBe('');
    const prose = '&'.repeat(100_000) + '<'.repeat(100_000);
    expect(htmlToText(prose)).toBe(prose);
  });

  it('separates table cells with tabs and rows with line breaks', () => {
    expect(
      htmlToText('<table><tr><th>Key</th><th>Value</th></tr><tr><td>a</td><td>b</td></tr></table>')
    ).toBe('Key\tValue\na\tb\n');
  });

  it('keeps one tab between cells when a cell is empty or ends in whitespace', () => {
    expect(htmlToText('<table><tr><td></td><td>b</td><td>c</td></tr></table>')).toBe('\tb\tc\n');
    expect(htmlToText('<table><tr><td>a</td><td></td><td>c</td></tr></table>')).toBe('a\t\tc\n');
    expect(htmlToText('<table><tr><td>a </td><td>b</td></tr></table>')).toBe('a \tb\n');
    expect(htmlToText('<tr><td>a</td><td>b</td></tr><tr><td>c</td></tr>')).toBe('a\tb\nc\n');
  });

  it('keeps the outer row tabs around a nested table', () => {
    expect(
      htmlToText(
        '<table><tr><td><table><tr><td>inner</td></tr></table>tail</td><td>next</td></tr></table>'
      )
    ).toBe('inner\ntail\tnext\n');
  });

  it('starts block elements on their own line without doubling breaks', () => {
    expect(htmlToText('above<hr>below')).toBe('above\nbelow');
    expect(htmlToText('<section>one</section><section>two</section>')).toBe('one\ntwo\n');
    expect(htmlToText('text<div>block</div>after')).toBe('text\nblock\nafter');
    expect(htmlToText('<dl><dt>term</dt><dd>def</dd></dl>')).toBe('term\ndef\n');
  });

  it('adds nothing at inline element boundaries', () => {
    expect(htmlToText('un<b>believ</b>able <span>x</span><a href="#">y</a><code>z</code>')).toBe(
      'unbelievable xyz'
    );
    expect(htmlToText('<b>bold</b><i>italic</i>')).toBe('bolditalic');
  });
});
