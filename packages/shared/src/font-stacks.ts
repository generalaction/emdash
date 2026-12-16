/**
 * System-first monospace stack for technical text (hashes, paths, code).
 *
 * `ui-monospace` selects SF Mono where the engine supports it (Safari). Chromium
 * treats it as an unknown family name, so the named SF Mono entries follow it.
 * The remaining entries are the built-in monospace fonts of older macOS, Windows,
 * and common Linux distributions, then the generic family.
 *
 * CSS files cannot import this list. Stylesheets that repeat it are guarded by
 * convergence tests.
 */
export const SYSTEM_MONOSPACE_FONT_FAMILIES: readonly string[] = [
  'ui-monospace',
  'SFMono-Regular',
  'SF Mono',
  'Menlo',
  'Monaco',
  'Consolas',
  'Liberation Mono',
  'Courier New',
  'monospace',
];

/**
 * Monospace stack for surfaces that bundle JetBrains Mono (chat transcripts and
 * @emdash/ui components), with the system stack as fallback.
 */
export const BUNDLED_MONOSPACE_FONT_FAMILIES: readonly string[] = [
  'JetBrains Mono Variable',
  'JetBrains Mono',
  ...SYSTEM_MONOSPACE_FONT_FAMILIES,
];

/** Serializes a family list to a CSS `font-family` value, quoting names with spaces. */
export function toCssFontFamily(families: readonly string[]): string {
  return families.map((family) => (/\s/.test(family) ? `'${family}'` : family)).join(', ');
}
