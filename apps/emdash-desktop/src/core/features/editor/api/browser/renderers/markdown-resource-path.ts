const PERCENT_ESCAPES = /(?:%[0-9a-f]{2})+/giu;

/**
 * Returns the path of a Markdown image or link URL with its percent escapes decoded, ready for
 * `resolveWorkspaceResourcePath`. react-markdown hands `img` and `a` components encoded URLs
 * (`docs/my shot.png` arrives as `docs/my%20shot.png`), while workspace files are named by the
 * decoded path.
 */
export function decodeMarkdownResourcePath(url: string): string {
  const path = url.split(/[?#]/u, 1)[0] ?? '';
  // Decoded run by run: a literal `%` (`50%off.png`) or a run that is not UTF-8 stays as written
  // without keeping the rest of the path encoded.
  const decoded = path.replace(PERCENT_ESCAPES, (escapes) => {
    try {
      return decodeURIComponent(escapes);
    } catch {
      return escapes;
    }
  });
  // The resolver cuts its input at `?` and `#`, so a path with either one escaped stays encoded.
  return /[?#]/u.test(decoded) ? path : decoded;
}
