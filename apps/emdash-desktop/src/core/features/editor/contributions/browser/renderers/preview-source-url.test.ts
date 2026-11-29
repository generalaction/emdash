/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { pointAtPreviewSource, previewSourceUrl } from './preview-source-url';

type Values = Record<string, unknown>;

// Run classic script source with `window` bound to a plain object; throws on a syntax error.
function runScript(source: string): Values {
  const target: Values = {};
  const fn = (0, eval)(`(function (window) {\n${source}\n})`) as (window: Values) => void;
  fn(target);
  return target;
}

function decodeDataUrl(url: string): string {
  const [, base64] = url.split(';base64,');
  const binary = atob(base64 ?? '');
  return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
}

// Rewrite the element the way the HTML preview does, serialize, and parse the result again as
// the sandboxed iframe would.
function roundTrip(markup: string, attribute: 'src' | 'href', url: string): Document {
  const doc = new DOMParser().parseFromString(
    `<!DOCTYPE html><html><head></head><body>${markup}<p id="after">after</p></body></html>`,
    'text/html'
  );
  doc.querySelector('[data-target]')!.setAttribute(attribute, url);
  return new DOMParser().parseFromString(
    '<!DOCTYPE html>\n' + doc.documentElement.outerHTML,
    'text/html'
  );
}

const SCRIPTS: Record<string, string> = {
  'less-than followed by a regex literal': 'var a = 1; window.x = a </b/;',
  'Unicode regex containing <!--': 'window.r = /<!--/u.test("<!--");',
  'strings with every closer': `window.s = ["</script>", "</script >", "</SCRIPT>", "<!--<script>", "</style>"];`,
  'template literal': 'window.t = `</script ><!--<script> ${1 + 1}`;',
  'String.raw keeps raw text': 'window.raw = String.raw`</div><\\/x>`;',
  'regex literals': 'window.re = [/<\\/script>/.test("</script>"), /<script/i.source];',
  comments: '// </script> <!--<script>\n/* </script > */ window.c = 1;',
  'non-ASCII text': 'window.u = "Grüße 日本語 😀  ";',
};

describe('previewSourceUrl', () => {
  for (const [label, source] of Object.entries(SCRIPTS)) {
    it(`keeps script source byte-for-byte and outside the HTML: ${label}`, () => {
      const url = previewSourceUrl('text/javascript', source);
      const parsed = roundTrip('<script data-target src="app.js"></script>', 'src', url);

      const scripts = parsed.querySelectorAll('script');
      expect(scripts).toHaveLength(1);
      expect(scripts[0]!.textContent).toBe('');
      expect(parsed.getElementById('after')?.parentElement?.tagName).toBe('BODY');

      const loaded = decodeDataUrl(scripts[0]!.getAttribute('src') ?? '');
      expect(loaded).toBe(source);
      expect(runScript(loaded)).toEqual(runScript(source));
    });
  }

  it('keeps stylesheet source byte-for-byte for CSS containing closing-tag text', () => {
    const css = 'p::after { content: "</style ></STYLE><!--<script>"; } /* </style> */';
    const url = previewSourceUrl('text/css', css);
    const parsed = roundTrip('<link data-target rel="stylesheet" href="app.css">', 'href', url);

    expect(parsed.querySelectorAll('link[rel="stylesheet"]')).toHaveLength(1);
    expect(parsed.querySelectorAll('style')).toHaveLength(0);
    expect(parsed.getElementById('after')?.parentElement?.tagName).toBe('BODY');
    expect(decodeDataUrl(parsed.querySelector('link')!.getAttribute('href') ?? '')).toBe(css);
  });

  it('labels the data URL with the resource type and UTF-8', () => {
    expect(previewSourceUrl('text/javascript', '')).toBe(
      'data:text/javascript;charset=utf-8;base64,'
    );
    expect(previewSourceUrl('text/css', 'a{}')).toMatch(/^data:text\/css;charset=utf-8;base64,/);
  });

  it('drops integrity from a rewritten stylesheet whose bytes changed', () => {
    const doc = new DOMParser().parseFromString(
      '<link rel="stylesheet" href="a.css" integrity="sha256-original" crossorigin="anonymous">',
      'text/html'
    );
    const link = doc.querySelector('link')!;
    pointAtPreviewSource(link, 'stylesheet', 'a { background: url(data:image/png;base64,AAAA) }');

    expect(link.hasAttribute('integrity')).toBe(false);
    expect(link.getAttribute('href')).toMatch(/^data:text\/css;/);
    expect(link.getAttribute('crossorigin')).toBe('anonymous');
  });

  it('drops integrity from a script and keeps its other attributes', () => {
    const doc = new DOMParser().parseFromString(
      '<script src="a.js" integrity="sha256-original" type="module" defer></script>',
      'text/html'
    );
    const script = doc.querySelector('script')!;
    pointAtPreviewSource(script, 'script', 'window.x = 1;');

    expect(script.hasAttribute('integrity')).toBe(false);
    expect(script.getAttribute('type')).toBe('module');
    expect(script.hasAttribute('defer')).toBe(true);
    expect(script.getAttribute('src')).toMatch(/^data:text\/javascript;/);
  });
});
