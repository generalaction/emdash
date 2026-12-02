/**
 * Pure types and HTML-injection utility for the recovery window. This module has
 * no imports so it is trivially testable and cannot contribute to a boot failure.
 */

export type RecoveryState = {
  errorMessage: string;
  /** The failure was a start-up timeout: say so, since trying again can work. */
  timedOut: boolean;
  version: string;
  updaterActive: boolean;
  updateStatus: string;
  availableVersion: string | undefined;
  downloadProgress: number | undefined;
  error: string | undefined;
};

/**
 * Replace the `__RECOVERY_BOOTSTRAP__` sentinel in the HTML template with the
 * serialised bootstrap payload. Every `<` in the JSON is written as `\u003c`, so
 * no value can close the inline script (in any spelling, such as `</script >`
 * or `</SCRIPT>`) or open an HTML comment; U+2028 and U+2029 are escaped too.
 * The JSON is inserted with a replacer function so `$` patterns in a value are
 * not expanded by String.prototype.replace.
 */
export function injectBootstrap(html: string, bootstrap: RecoveryState): string {
  const sentinel = '__RECOVERY_BOOTSTRAP__';
  if (!html.includes(sentinel)) {
    throw new Error('Recovery HTML is missing its bootstrap sentinel');
  }
  const json = JSON.stringify(bootstrap, (_key, value: unknown) =>
    value === undefined ? null : value
  )
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return html.replace(sentinel, () => json);
}
