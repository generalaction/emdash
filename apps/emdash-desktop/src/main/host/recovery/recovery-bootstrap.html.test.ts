/**
 * @vitest-environment jsdom
 */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { injectBootstrap, type RecoveryState } from './recovery-bootstrap';
import recoveryHtmlTemplate from './recovery.html?raw';

const base: RecoveryState = {
  errorMessage: 'Test error',
  timedOut: false,
  version: '1.2.3',
  updaterActive: false,
  updateStatus: 'idle',
  availableVersion: undefined,
  downloadProgress: undefined,
  error: undefined,
};

const HOSTILE = [
  '</script ><p id="injected">x</p>',
  '</SCRIPT><p id="injected">x</p>',
  '</script\n><p id="injected">x</p>',
  '<!--<script>',
  '<script>',
  'line\u2028separator\u2029paragraph',
  "dollar $' $` $& $$ patterns",
];

// Parse the page as the recovery window would and read back the bootstrap literal.
function loadRecoveryPage(state: RecoveryState) {
  const html = injectBootstrap(recoveryHtmlTemplate, state);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const scripts = [...doc.querySelectorAll('script')];
  const bootstrap = scripts.find((script) => script.textContent?.includes('var state ='));
  const literal = bootstrap?.textContent?.match(/var state = ([\s\S]*?);\n/)?.[1];
  return {
    doc,
    scripts,
    state: literal ? (JSON.parse(literal) as RecoveryState) : null,
  };
}

describe('injectBootstrap in the real recovery page', () => {
  for (const value of HOSTILE) {
    it(`keeps the bootstrap script intact for ${JSON.stringify(value)}`, () => {
      const reference = loadRecoveryPage(base);
      const page = loadRecoveryPage({ ...base, errorMessage: value, error: value });

      expect(page.scripts).toHaveLength(reference.scripts.length);
      expect(page.doc.getElementById('injected')).toBeNull();
      expect(page.state).toEqual({
        ...base,
        errorMessage: value,
        error: value,
        availableVersion: null,
        downloadProgress: null,
      });
    });
  }
});

// Run the page script, as the recovery window does.
function renderRecoveryPage(state: RecoveryState): Document {
  const html = injectBootstrap(recoveryHtmlTemplate, state);
  return new JSDOM(html, { runScripts: 'dangerously' }).window.document;
}

describe('recovery page actions', () => {
  it('leads with trying again and keeps checking for updates as a secondary action', () => {
    const doc = renderRecoveryPage(base);

    const buttons = [...doc.querySelectorAll('.actions button')].map((b) => b.textContent);
    expect(buttons).toEqual(['Try again', 'Check for updates', 'Open logs', 'Quit']);
    expect(doc.querySelector('button.primary')?.textContent).toBe('Try again');
    expect(doc.querySelector<HTMLElement>('#timeout-note')?.hidden).toBe(true);
  });

  it('says the last start took too long when it timed out', () => {
    const doc = renderRecoveryPage({ ...base, timedOut: true });

    const note = doc.querySelector<HTMLElement>('#timeout-note');
    expect(note?.hidden).toBe(false);
    expect(note?.textContent).toContain('The last start took too long');
  });
});
