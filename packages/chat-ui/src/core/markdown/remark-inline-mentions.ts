/**
 * remarkInlineMentions — unified transform plugin that rewrites inline mention
 * and command spans to `MdastMention` nodes.
 *
 * Runs two passes after remark's parse phase:
 *
 * Pass 1 — bracket fold: find `link` nodes whose immediately-preceding `text`
 *   sibling ends with `@`. Strip the `@` from the text, resolve the link URL
 *   via the mentionProvider, and replace the link with a `mention` node.
 *   This handles `@[label](target)` and `@[label](<path with spaces>)`.
 *
 * Pass 2 — text split: walk `text` nodes and split any `@bare` or `/command`
 *   spans into separate `mention` nodes, resolving via the providers.
 *   Inherits the same boundary rules as the old `splitAtMentions` helper.
 *
 * Per-call data (providers, uri) is read from `file.data` so the processor
 * can be built once at module scope and reused across calls.
 */

import { AT_BARE_PATTERN, SLASH_PATTERN, stringifyMention } from '@emdash/shared/markdown';
import type { Link, Parent, Root, Text } from 'mdast';
import { toString } from 'mdast-util-to-string';
import { SKIP, visit } from 'unist-util-visit';
import type { VFile } from 'vfile';
import type { CommandProvider } from './command-provider';
import type { MdastMention } from './mdast-mention';
import type { MentionProvider } from './mention-provider';

/** Shape of the per-call data threaded through the VFile. */
export interface ParseData {
  messageId: string;
  startN: number;
  uri?: string;
  mentionProvider?: MentionProvider;
  commandProvider?: CommandProvider;
}

type AnyNode = Text | MdastMention;

export function remarkInlineMentions() {
  return (tree: Root, file: VFile): void => {
    const { mentionProvider, commandProvider, uri } = file.data as unknown as ParseData;

    // ── Pass 1: fold @[label](target) links into mention nodes ──────────────
    //
    // remark has already parsed `[label](target)` as a `link` node; we detect
    // the `@` prefix by inspecting the immediately-preceding text sibling.
    if (mentionProvider) {
      visit(tree, 'link', (node: Link, index: number | undefined, parent: Parent | undefined) => {
        if (index == null || !parent) return;
        const prev = parent.children[index - 1];
        if (prev?.type !== 'text') return;
        const textNode = prev as Text;
        if (!textNode.value.endsWith('@')) return;

        // Strip the trailing '@' from the preceding text.
        textNode.value = textNode.value.slice(0, -1);

        const source = String(file.value);
        const label = writtenLabel(node, source) ?? toString(node);
        const fileTarget = canonicalFileTarget(node, source, label);
        const target = fileTarget?.target ?? node.url;
        const meta = mentionProvider.resolve(target, uri) ?? null;

        const mention: MdastMention = {
          type: 'mention',
          syntax: 'at-bracket',
          label,
          target,
          name: meta?.name ?? label,
          mentionKind: meta?.kind ?? 'file',
          iconClass: meta?.iconClass,
          iconUrl: meta?.iconUrl,
        };

        if (fileTarget?.literalBackslash && mention.mentionKind === 'file') {
          mention.literalBackslash = true;
        }

        // Replace the link node with the mention node.
        parent.children[index] = mention as unknown as (typeof parent.children)[number];
        return SKIP;
      });
    }

    // ── Pass 2: split text nodes on @bare and /command ──────────────────────
    visit(tree, 'text', (node: Text, index: number | undefined, parent: Parent | undefined) => {
      if (index == null || !parent) return;
      const replacements = splitTextNode(node.value, mentionProvider, commandProvider, uri);
      if (replacements.length === 1 && (replacements[0] as { type: string }).type === 'text')
        return;
      parent.children.splice(index, 1, ...(replacements as typeof parent.children));
      // Return the new index to skip re-visiting the injected nodes.
      return [SKIP, index + replacements.length] as [typeof SKIP, number];
    });
  };
}

/**
 * Remark decodes character references even in file paths. Prefer the literal
 * path only for an exact composer spelling. Identical handwritten mentions
 * are indistinguishable. Keep aliases, titles, references and schemes as Markdown.
 */
function canonicalFileTarget(
  node: Link,
  source: string,
  label: string
): { target: string; literalBackslash: boolean } | undefined {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const labelEnd = node.children.at(-1)?.position?.end.offset;
  if (node.title != null || start == null || end == null || labelEnd == null) return;

  // Stay inside this link and undo only the writer's angle-destination escapes.
  const dest = source.slice(labelEnd + 2, end - 1);
  if (dest === node.url || !/[&\\]/.test(dest) || /[\r\n]/.test(dest)) return;
  const target = dest.startsWith('<') ? dest.slice(1, -1).replace(/\\([\\<>])/g, '$1') : dest;
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|\\\\|[?#])/i.test(node.url)) return;

  // Picker paths use '/' even on Windows. A POSIX basename can contain a backslash.
  // Also accept a backslash-only path serialized with its short basename.
  const parts = target.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return;
  const shortName = parts.length === 1 ? target.split('\\').at(-1) : undefined;
  if (label !== parts.at(-1) && label !== shortName) return;

  const serialized = stringifyMention({ label, target, kind: 'file' });
  if (source.slice(start - 1, end) !== serialized) return;

  // A short Windows-style label can recover entities, but only the full
  // portable basename identifies a literal backslash on POSIX.
  return { target, literalBackslash: label === parts.at(-1) && target.includes('\\') };
}

/**
 * The link text as written, with backslash escapes removed. The composer
 * writes a file's name into the label unescaped, so reading the label as
 * markdown would change names such as `__init__.py` (bold "init.py") or
 * `` a`b`.ts `` (code span). Returns undefined when positions are missing or
 * the label spans lines: the composer writes one-line labels, and a later line
 * can start with block markers (`>` in a quote) that are not part of it.
 */
function writtenLabel(node: Link, source: string): string | undefined {
  const start = node.children[0]?.position?.start.offset;
  const end = node.children[node.children.length - 1]?.position?.end.offset;
  if (start === undefined || end === undefined) return undefined;
  const written = source.slice(start, end);
  if (/[\r\n]/.test(written)) return undefined;
  return written.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/**
 * Split a text value on `@bare` and `/command` patterns, returning a mix of
 * Text and MdastMention nodes. Returns a single-element array with the
 * original text node when nothing is matched.
 */
function splitTextNode(
  value: string,
  mentionProvider: MentionProvider | undefined,
  commandProvider: CommandProvider | undefined,
  uri: string | undefined
): AnyNode[] {
  const hasAt = mentionProvider && value.includes('@');
  const hasSlash = commandProvider && value.includes('/');
  if (!hasAt && !hasSlash) return [{ type: 'text', value }];

  type Hit = { index: number; length: number; node: MdastMention };
  const hits: Hit[] = [];

  if (mentionProvider) {
    const re = new RegExp(AT_BARE_PATTERN, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(value)) !== null) {
      const token = m[1];
      const meta = mentionProvider.resolve(token, uri);
      if (!meta) continue;
      hits.push({
        index: m.index,
        length: m[0].length,
        node: {
          type: 'mention',
          syntax: 'at-bare',
          label: meta.label,
          target: meta.id,
          name: meta.name,
          mentionKind: meta.kind,
          iconClass: meta.iconClass,
          iconUrl: meta.iconUrl,
        },
      });
    }
  }

  if (commandProvider) {
    const re = new RegExp(SLASH_PATTERN, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(value)) !== null) {
      const token = m[1];
      const meta = commandProvider.resolve(token, uri);
      if (!meta) continue;
      // The full match may include a leading whitespace (the lookbehind alternative);
      // skip it so the slice starts at the actual '/'.
      const prefixLen = m[0].length - token.length - 1;
      hits.push({
        index: m.index + prefixLen,
        length: 1 + token.length,
        node: {
          type: 'mention',
          syntax: 'slash',
          label: `/${meta.name}`,
          tone: 'command',
          name: meta.name,
        },
      });
    }
  }

  if (hits.length === 0) return [{ type: 'text', value }];

  hits.sort((a, b) => a.index - b.index);

  const result: AnyNode[] = [];
  let last = 0;

  for (const hit of hits) {
    if (hit.index > last) {
      result.push({ type: 'text', value: value.slice(last, hit.index) });
    }
    result.push(hit.node);
    last = hit.index + hit.length;
  }

  if (last < value.length) {
    result.push({ type: 'text', value: value.slice(last) });
  }

  return result;
}
