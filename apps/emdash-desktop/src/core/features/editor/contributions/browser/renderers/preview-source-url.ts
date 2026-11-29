/**
 * Build a `data:` URL for a script or stylesheet referenced by a previewed HTML file.
 *
 * The preview iframe is sandboxed without same-origin access, so it cannot load workspace files
 * by relative URL. Pointing the existing `<script src>` / `<link href>` at a data URL keeps the
 * source out of the HTML text entirely: the HTML parser never reads it, so no sequence in the
 * file (`</script`, `<!--`, …) can end the element, and the code runs byte-for-byte unchanged.
 */
export function previewSourceUrl(mimeType: 'text/javascript' | 'text/css', source: string): string {
  return `data:${mimeType};charset=utf-8;base64,${utf8ToBase64(source)}`;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

/**
 * Point a referenced `<script src>` or `<link rel="stylesheet" href>` at a data: URL of its
 * (possibly rewritten) source. `integrity` is removed: the hash covers the file as served, but the
 * preview may change the bytes (stylesheet image URLs are inlined, and text is decoded and
 * re-encoded), and the inline elements the preview used before ignored it as well.
 */
export function pointAtPreviewSource(
  element: Element,
  kind: 'script' | 'stylesheet',
  source: string
): void {
  if (kind === 'script') element.setAttribute('src', previewSourceUrl('text/javascript', source));
  else element.setAttribute('href', previewSourceUrl('text/css', source));
  element.removeAttribute('integrity');
}
