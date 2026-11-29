/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import { injectBootstrap, type RecoveryState } from './recovery-bootstrap';
import recoveryHtmlTemplate from './recovery.html?raw';

const base: RecoveryState = {
  errorMessage: 'Test error',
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
