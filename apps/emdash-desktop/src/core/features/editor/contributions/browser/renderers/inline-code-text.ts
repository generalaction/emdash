/**
 * Make JavaScript or CSS source safe to place inside an inline `<script>` / `<style>` element.
 *
 * The HTML parser ends a script or style element at `</script` / `</style` in any case and
 * followed by whitespace, `/` or `>`, and `<!--` followed later by `<script` switches script
 * parsing into a state where the real closing tag is skipped. Rather than listing spellings,
 * every `</` becomes `<\/` and every `<!--` becomes `<\!--`, so the element can only end at the
 * closing tag the serializer writes.
 *
 * This is for source code, not data: `\/` and `\!` keep their meaning inside JS strings, regular
 * expressions, template literals and comments, and inside CSS strings and comments. Code that
 * relies on a literal `</` outside those (for example `a </re/`) is not supported. Data that is
 * serialized into a script should instead escape every `<` (see the recovery bootstrap).
 */
export function escapeInlineCodeText(source: string): string {
  return source.replace(/<\//g, '<\\/').replace(/<!--/g, '<\\!--');
}
