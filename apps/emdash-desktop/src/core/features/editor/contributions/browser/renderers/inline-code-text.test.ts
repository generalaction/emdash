/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { escapeInlineCodeText } from './inline-code-text';

type Values = { __values?: string[]; __regex?: boolean };

// Run script text with `window` bound to a plain object so its results can be compared.
function runScript(code: string): Values {
  const target: Values = {};
  const fn = (0, eval)(`(function (window) {\n${code}\n})`) as (window: Values) => void;
  fn(target);
  return target;
}

// Serialize the way the HTML preview does (textContent, then outerHTML), then parse it again as
// the sandboxed iframe would.
function roundTrip(tag: 'script' | 'style', source: string): Document {
  const doc = new DOMParser().parseFromString(
    '<!DOCTYPE html><html><body></body></html>',
    'text/html'
  );
  const el = doc.createElement(tag);
  el.textContent = escapeInlineCodeText(source);
  doc.body.appendChild(el);
  const marker = doc.createElement('p');
  marker.id = 'after';
  doc.body.appendChild(marker);
  return new DOMParser().parseFromString(
    '<!DOCTYPE html>\n' + doc.documentElement.outerHTML,
    'text/html'
  );
}

const HOSTILE_STRINGS = [
  '</script >',
  '</SCRIPT>',
  '</script\n>',
  '</script/x>',
  '<!--',
  '<!--<script>',
  '<script>',
  '</style >',
  '`</ScRiPt\t>`',
];

describe('escapeInlineCodeText', () => {
  for (const hostile of HOSTILE_STRINGS) {
    it(`keeps a script element intact and its code unchanged for ${JSON.stringify(hostile)}`, () => {
      const source = [
        `window.__values = [${JSON.stringify(hostile)}, '${hostile.replace(/\n/g, '\\n')}'];`,
        `window.__regex = /${hostile.replace(/[/\\[\]()*+?.^$|{}]/g, '\\$&').replace(/\n/g, '\\n')}/.test(${JSON.stringify(hostile)});`,
        `// comment ${hostile.replace(/\n/g, ' ')}`,
      ].join('\n');
      const parsed = roundTrip('script', source);

      const scripts = parsed.querySelectorAll('script');
      expect(scripts).toHaveLength(1);
      expect(parsed.getElementById('after')?.parentElement?.tagName).toBe('BODY');

      const sandbox = runScript(scripts[0]!.textContent ?? '');
      const reference = runScript(source);
      expect(reference.__regex).toBe(true);
      expect(sandbox).toEqual(reference);
    });
  }

  it('keeps a style element intact for CSS containing closing-tag text', () => {
    const css = 'p::after { content: "</style ></STYLE><!--<script>"; } /* </style> */';
    const parsed = roundTrip('style', css);

    expect(parsed.querySelectorAll('style')).toHaveLength(1);
    expect(parsed.getElementById('after')?.parentElement?.tagName).toBe('BODY');
  });

  it('leaves ordinary code without closing-tag or comment-open text unchanged', () => {
    const js = 'if (a < b && c > d) { x = `<div>${y}</div>`.length; }';
    expect(escapeInlineCodeText('const n = a < b;')).toBe('const n = a < b;');
    expect(escapeInlineCodeText(js)).toBe(
      'if (a < b && c > d) { x = `<div>${y}<\\/div>`.length; }'
    );
  });
});
