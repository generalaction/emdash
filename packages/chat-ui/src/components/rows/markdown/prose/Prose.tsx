import { useCommands } from '@components/contexts/CommandsContext';
import { useStreamAnimation } from '@components/contexts/StreamContext';
import { useTheme } from '@components/contexts/ThemeContext';
import { BlockFrame } from '@components/engine/block-frame';
import { MentionAtIcon } from '@components/primitives/icons/MentionAtIcon';
import { MentionFileIcon } from '@components/primitives/icons/MentionFileIcon';
import { MentionIssueIcon } from '@components/primitives/icons/MentionIssueIcon';
import { MentionSymbolIcon } from '@components/primitives/icons/MentionSymbolIcon';
import type { BulletLayout, LineLayout, ProseLaidOut } from '@core/layout/layout-types';
import { mentionDisplayText } from '@core/markdown/document';
import type { InlineMention, InlineRun } from '@core/markdown/document';
import { For, Match, Show, Switch, createEffect, createMemo, type JSX } from 'solid-js';
import {
  bulletColor,
  commandChip,
  inlineCodeChip,
  linkFragment,
  mentionChip,
  mentionChipByKind,
  mentionPlain,
  pbullet,
  pf,
  pfVariants,
  pline,
  pquoteRail,
  quoteRailBar,
  strikeFragment,
  strikeLinkFragment,
} from './prose.css';
import { streamWord } from '@styles/effects.css';

// ── Compact per-fragment snapshot (no retained paragraph runs[] or slices) ────

type CompactTextRun = {
  readonly kind: 'text';
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strike?: boolean;
  readonly href?: string;
};

type CompactCodeRun = {
  readonly kind: 'code';
  readonly href?: string;
};

type CompactBreakRun = {
  readonly kind: 'break';
};

type CompactRun = CompactTextRun | CompactCodeRun | InlineMention | CompactBreakRun;

type CompactFragment = {
  readonly text: string;
  readonly x: number;
  readonly run: CompactRun;
};

const PLAIN_TEXT_RUN: CompactTextRun = Object.freeze({ kind: 'text' });
const CODE_RUN: CompactCodeRun = Object.freeze({ kind: 'code' });
const BREAK_RUN: CompactBreakRun = Object.freeze({ kind: 'break' });

/**
 * Copy a string into a standalone flat string so retained line fragments and
 * DOM text nodes cannot pin an entire historical paragraph string via V8's
 * SlicedString backing parent after the source run is replaced.
 */
function detachString(s: string): string {
  const len = s.length;
  if (len === 0) return '';
  const CHUNK = 4096;
  if (len <= CHUNK) {
    const codes = new Array<number>(len);
    for (let i = 0; i < len; i++) codes[i] = s.charCodeAt(i);
    return String.fromCharCode(...codes);
  }
  let out = '';
  for (let offset = 0; offset < len; offset += CHUNK) {
    const end = Math.min(offset + CHUNK, len);
    const chunkLen = end - offset;
    const codes = new Array<number>(chunkLen);
    for (let i = 0; i < chunkLen; i++) codes[i] = s.charCodeAt(offset + i);
    out += String.fromCharCode(...codes);
  }
  return out;
}

function toCompactRun(run: InlineRun): CompactRun {
  if (run.kind === 'text') {
    if (!run.bold && !run.italic && !run.strike && run.href === undefined) {
      return PLAIN_TEXT_RUN;
    }
    return {
      kind: 'text',
      bold: run.bold,
      italic: run.italic,
      strike: run.strike,
      href: run.href !== undefined ? detachString(run.href) : undefined,
    };
  }
  if (run.kind === 'code') {
    return run.href === undefined ? CODE_RUN : { kind: 'code', href: detachString(run.href) };
  }
  if (run.kind === 'break') return BREAK_RUN;
  return {
    kind: 'mention',
    label: detachString(run.label),
    tone: run.tone !== undefined ? detachString(run.tone) : undefined,
    id: run.id !== undefined ? detachString(run.id) : undefined,
    literalBackslash: run.literalBackslash,
    name: run.name !== undefined ? detachString(run.name) : undefined,
    mentionKind: run.mentionKind,
    iconClass: run.iconClass !== undefined ? detachString(run.iconClass) : undefined,
    iconUrl: run.iconUrl !== undefined ? detachString(run.iconUrl) : undefined,
  };
}

function compactRunMatches(compact: CompactRun, run: InlineRun | undefined): boolean {
  if (!run || compact.kind !== run.kind) return false;
  if (compact.kind === 'text' && run.kind === 'text') {
    return (
      Boolean(compact.bold) === Boolean(run.bold) &&
      Boolean(compact.italic) === Boolean(run.italic) &&
      Boolean(compact.strike) === Boolean(run.strike) &&
      compact.href === run.href
    );
  }
  if (compact.kind === 'code' && run.kind === 'code') return compact.href === run.href;
  if (compact.kind === 'mention' && run.kind === 'mention') {
    return (
      compact.label === run.label &&
      compact.id === run.id &&
      compact.name === run.name &&
      compact.tone === run.tone &&
      compact.mentionKind === run.mentionKind &&
      compact.literalBackslash === run.literalBackslash &&
      compact.iconClass === run.iconClass &&
      compact.iconUrl === run.iconUrl
    );
  }
  return true;
}

// ── Fragment ──────────────────────────────────────────────────────────────────

function fragKey(run: CompactRun, variant: string): string {
  if (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(variant)) return `pf--${variant}`;
  if (run.kind === 'code') return 'pf--inline-code';
  if (run.kind === 'mention') return 'pf--mention';
  if (run.kind === 'text') {
    if (run.bold && run.italic) return 'pf--bold-italic';
    if (run.bold) return 'pf--bold';
    if (run.italic) return 'pf--italic';
    if (run.href) return 'pf--link';
  }
  return 'pf--body';
}

function fragVisualClass(run: CompactRun, variant: string): string {
  const strike = run.kind === 'text' && run.strike ? strikeFragment : '';
  if (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(variant)) return strike;
  if (run.kind === 'code') return run.href ? `${inlineCodeChip} ${linkFragment}` : inlineCodeChip;
  if (run.kind === 'mention') {
    const mention = run;
    // Slash-command chips use a dedicated style.
    if (mention.tone === 'command') return commandChip;
    // Resolved context mentions use per-kind background colors.
    // Plain/math mentions (no mentionKind) keep the rounded-full blue tint.
    if (mention.mentionKind) return mentionChipByKind[mention.mentionKind] ?? mentionChip;
    return mentionPlain;
  }
  if (run.kind === 'text' && run.href) {
    return strike ? `${linkFragment} ${strikeLinkFragment}` : linkFragment;
  }
  return strike;
}

// ── Word-splitting for streaming animation ────────────────────────────────────

function isWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x20) {
    return (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c ||
      code === 0x0b
    );
  }
  return code >= 0xa0 && /\s/.test(text[index]);
}

/**
 * Count non-whitespace words in a text fragment without allocating split arrays.
 * Matches `text.split(/\s+/).filter((w) => w.length > 0).length` identically.
 */
function countFragmentWords(text: string): number {
  let count = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    if (isWhitespaceAt(text, i)) {
      inWord = false;
    } else if (!inWord) {
      inWord = true;
      count++;
    }
  }
  return count;
}

/**
 * Render a streaming text fragment that contains at least one newly-revealed word.
 * Already-revealed words (and surrounding whitespace) before the frontier are kept
 * as a single plain-text prefix; words at or past the frontier get `streamWord`
 * spans while preserving exact `white-space: pre` whitespace.
 */
function renderStreamingFragmentNodes(
  text: string,
  wordOffset: number,
  frontier: number
): JSX.Element[] {
  const nodes: JSX.Element[] = [];
  let wordIdx = wordOffset;
  let plainStart = 0;
  let i = 0;

  while (i < text.length) {
    while (i < text.length && isWhitespaceAt(text, i)) i++;
    if (i >= text.length) break;
    const wordStart = i;
    while (i < text.length && !isWhitespaceAt(text, i)) i++;
    const idx = wordIdx++;
    if (idx >= frontier) {
      if (wordStart > plainStart) {
        nodes.push(text.slice(plainStart, wordStart));
      }
      nodes.push(<span class={streamWord}>{text.slice(wordStart, i)}</span>);
      plainStart = i;
    }
  }

  if (plainStart < text.length) {
    nodes.push(text.slice(plainStart));
  }

  return nodes;
}

// ── Fragment ──────────────────────────────────────────────────────────────────

function ProseFragment(props: {
  frag: CompactFragment;
  variant: string;
  blockId: string;
  /** Absolute word index of the first word in this fragment (0-based). Set only when streaming. */
  wordOffset?: number;
  /** Frontier: words already revealed on the previous render. Set only when streaming. */
  frontier?: number;
}) {
  const commands = useCommands();
  const chips = useTheme()().chips;
  const run = props.frag.run;
  const blockId = props.blockId;
  const key = fragKey(run, props.variant);
  const moduleCls = [pf, pfVariants[key]].filter(Boolean).join(' ');
  const visualCls = fragVisualClass(run, props.variant);
  const cls = visualCls ? `${moduleCls} ${visualCls}` : moduleCls;

  if ((run.kind === 'text' || run.kind === 'code') && run.href) {
    const href = run.href;
    const classification = () => commands().classifyLink?.(href);

    const handleClick = (e: MouseEvent) => {
      const result = classification();
      if (result?.kind === 'workspace-file') {
        e.preventDefault();
        commands().onOpenFile?.({
          path: result.path,
          ...(result.line === undefined ? {} : { line: result.line }),
          itemId: blockId,
          source: 'prose-link',
        });
      }
      // else: browser follows the <a> normally (new tab via target="_blank")
    };

    // Links are not word-animated (href spans are not appended incrementally).
    return (
      <a
        class={cls}
        style={{ left: `${props.frag.x}px` }}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={handleClick}
      >
        {props.frag.text}
      </a>
    );
  }

  if (run.kind === 'mention' && run.mentionKind) {
    const mention = run;
    // Mentions are not split; fade as a single unit when streaming.
    const isNew =
      props.wordOffset !== undefined &&
      props.frontier !== undefined &&
      props.wordOffset >= props.frontier;

    const handleMentionClick = () => {
      if (!mention.mentionKind) return;
      commands().onClickMention?.({
        id: mention.id ?? mention.label,
        label: mention.label,
        kind: mention.mentionKind,
        itemId: blockId,
        source: 'prose-mention',
        ...(mention.literalBackslash && { literalBackslash: true }),
      });
    };
    const isClickable = () => !!commands().onClickMention;

    return (
      <span
        classList={{ [cls]: true, [streamWord]: isNew }}
        onClick={handleMentionClick}
        style={{
          cursor: isClickable() ? 'pointer' : undefined,
          left: `${props.frag.x}px`,
          display: 'inline-flex',
          'align-items': 'center',
          gap: `${chips.mentionIconGap}px`,
        }}
      >
        <span
          style={{
            display: 'flex',
            width: `${chips.mentionIconW}px`,
            height: `${chips.mentionIconW}px`,
            'flex-shrink': '0',
            'align-items': 'center',
            'justify-content': 'center',
            overflow: 'hidden',
          }}
        >
          <Show
            when={mention.iconUrl}
            fallback={
              <Show
                when={mention.iconClass}
                fallback={
                  <Switch fallback={<MentionAtIcon />}>
                    <Match when={mention.mentionKind === 'file'}>
                      <MentionFileIcon />
                    </Match>
                    <Match when={mention.mentionKind === 'issue'}>
                      <MentionIssueIcon />
                    </Match>
                    <Match when={mention.mentionKind === 'symbol'}>
                      <MentionSymbolIcon />
                    </Match>
                  </Switch>
                }
              >
                {(ic) => <i class={`${ic()} leading-none`} style={{ 'font-size': '11px' }} />}
              </Show>
            }
          >
            {(url) => (
              <img
                src={url()}
                alt=""
                style={{ width: '100%', height: '100%', 'object-fit': 'contain' }}
              />
            )}
          </Show>
        </span>
        <span>{mentionDisplayText(mention)}</span>
      </span>
    );
  }

  // Plain text (body / bold / italic / code chip / plain mention).
  // Only split into animated word spans when this fragment actually contains
  // words at or past the streaming frontier; already-revealed fragments stay
  // plain text.
  if (props.wordOffset !== undefined && props.frontier !== undefined && run.kind === 'text') {
    return (
      <span class={cls} style={{ left: `${props.frag.x}px` }}>
        {renderStreamingFragmentNodes(props.frag.text, props.wordOffset, props.frontier)}
      </span>
    );
  }

  return (
    <span class={cls} style={{ left: `${props.frag.x}px` }}>
      {props.frag.text}
    </span>
  );
}

// ── Line ──────────────────────────────────────────────────────────────────────

function renderLineBreak() {
  return <br />;
}

function ProseLine(props: { entry: RenderedLine }) {
  const entry = props.entry;
  return (
    <div
      class={pline}
      style={{
        top: `${entry.top}px`,
        left: `${entry.left}px`,
        height: `${entry.lineHeight}px`,
      }}
    >
      {/* A direct br in the flex row makes Chromium resolve drags past the last
          glyph to the start of the row. Keep the separator out of that hit test. */}
      {entry.breaksBefore ? (
        <span aria-hidden="true" style={{ position: 'absolute' }}>
          {Array.from({ length: entry.breaksBefore }, renderLineBreak)}
        </span>
      ) : null}
      <For each={entry.fragments}>
        {(frag, i) => (
          <ProseFragment
            frag={frag}
            variant={entry.variant}
            blockId={entry.blockId}
            wordOffset={entry.fragWordOffsets?.[i()]}
            frontier={entry.frontier}
          />
        )}
      </For>
    </div>
  );
}

// ── Bullet & QuoteRail ────────────────────────────────────────────────────────

function ProseBullet(props: { bullet: BulletLayout }) {
  return (
    <span
      class={`${pbullet} ${bulletColor}`}
      style={{
        left: `${props.bullet.x}px`,
        top: `${props.bullet.top}px`,
        transform: props.bullet.alignEnd ? 'translate(-100%, -50%)' : undefined,
        'user-select': 'none',
      }}
      aria-hidden="true"
    >
      {props.bullet.char}
    </span>
  );
}

function ProseQuoteRail(props: { left: number }) {
  return <div class={`${pquoteRail} ${quoteRailBar}`} style={{ left: `${props.left}px` }} />;
}

// ── Line equality for incremental Prose updates ───────────────────────────────

type RenderedLine = {
  readonly breaksBefore: number | undefined;
  readonly top: number;
  readonly left: number;
  readonly lineHeight: number;
  readonly variant: string;
  readonly blockId: string;
  readonly fragments: CompactFragment[];
  readonly fragWordOffsets: Array<number | undefined> | undefined;
  readonly frontier: number | undefined;
  wordCount: number;
};

function lineContentEqual(
  prev: RenderedLine,
  line: LineLayout,
  lineHeight: number,
  runs: InlineRun[],
  variant: string,
  blockId: string
): boolean {
  if (
    prev.variant !== variant ||
    prev.blockId !== blockId ||
    prev.lineHeight !== lineHeight ||
    prev.breaksBefore !== line.breaksBefore ||
    prev.top !== line.top ||
    prev.left !== line.left
  ) {
    return false;
  }
  const prevFrags = prev.fragments;
  const nextFrags = line.fragments;
  let pi = 0;
  for (let i = 0; i < nextFrags.length; i++) {
    const nf = nextFrags[i];
    const run = runs[nf.runIndex];
    if (!run) continue;
    if (pi >= prevFrags.length) return false;
    const pf = prevFrags[pi++];
    if (pf.text !== nf.text || pf.x !== nf.x) return false;
    if (!compactRunMatches(pf.run, run)) return false;
  }
  return pi === prevFrags.length;
}

function buildRenderedLine(
  line: LineLayout,
  lineHeight: number,
  runs: InlineRun[],
  variant: string,
  blockId: string,
  rawOffsets: Array<number | undefined> | undefined,
  frontier: number | undefined,
  wordCount: number
): RenderedLine {
  const srcFrags = line.fragments;
  const fragments: CompactFragment[] = [];
  let compactOffsets: Array<number | undefined> | undefined;

  for (let i = 0; i < srcFrags.length; i++) {
    const nf = srcFrags[i];
    const run = runs[nf.runIndex];
    if (!run) continue;
    const ci = fragments.length;
    fragments.push({
      text: detachString(nf.text),
      x: nf.x,
      run: toCompactRun(run),
    });
    const off = rawOffsets?.[i];
    if (off !== undefined) {
      compactOffsets ??= new Array<number | undefined>(srcFrags.length);
      compactOffsets[ci] = off;
    }
  }

  return {
    breaksBefore: line.breaksBefore,
    top: line.top,
    left: line.left,
    lineHeight,
    variant,
    blockId,
    fragments,
    fragWordOffsets: compactOffsets,
    frontier: compactOffsets ? frontier : undefined,
    wordCount,
  };
}

// ── Main component ────────────────────────────────────────────────────────────

export type ProseProps = {
  block: ProseLaidOut;
  runs: InlineRun[];
  variant: string;
  /** Optional reactive tick used to settle streaming word spans on unchanged blocks. */
  animPass?: number;
};

export function Prose(props: ProseProps) {
  const streamAnim = useStreamAnimation();

  // Reconcile lines against the previous render so growing prose blocks keep
  // unchanged, already-revealed line DOM nodes mounted without retaining old
  // paragraph-wide `runs[]` arrays or V8 sliced-string backing buffers.
  let prevRendered: RenderedLine[] = [];

  const rendered = createMemo<{ lines: RenderedLine[]; totalWords: number; blockId: string }>(
    () => {
      const block = props.block;
      const runs = props.runs;
      const variant = props.variant;
      const blockId = detachString(block.id);
      const lineHeight = block.lineHeight;
      const lines = block.lines;
      const isStreaming = Boolean(streamAnim?.streaming());
      if (isStreaming) {
        // Subscribe to animPass only while streaming so settled blocks drop
        // finished streamWord spans on the following frame.
        void props.animPass;
      }

      const frontier = isStreaming && streamAnim ? (streamAnim.frontier.get(block.id) ?? 0) : 0;
      const nextRendered = new Array<RenderedLine>(lines.length);
      let cursor = 0;

      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const prev = prevRendered[li];

        if (!isStreaming) {
          if (
            prev !== undefined &&
            prev.fragWordOffsets === undefined &&
            lineContentEqual(prev, line, lineHeight, runs, variant, blockId)
          ) {
            nextRendered[li] = prev;
          } else {
            nextRendered[li] = buildRenderedLine(
              line,
              lineHeight,
              runs,
              variant,
              blockId,
              undefined,
              undefined,
              -1
            );
          }
          continue;
        }

        // Fast path while streaming: if this line's geometry, text, and inline
        // styles are identical to the previous frame AND it already contains zero
        // streamWord spans AND all of its words are below the frontier, reuse the
        // exact RenderedLine object so Solid <For> leaves its DOM untouched.
        if (
          prev !== undefined &&
          prev.fragWordOffsets === undefined &&
          prev.wordCount >= 0 &&
          cursor + prev.wordCount <= frontier &&
          lineContentEqual(prev, line, lineHeight, runs, variant, blockId)
        ) {
          cursor += prev.wordCount;
          nextRendered[li] = prev;
          continue;
        }

        const frags = line.fragments;
        let offsetsForLine: Array<number | undefined> | undefined;
        let lineWords = 0;
        for (let fi = 0; fi < frags.length; fi++) {
          const frag = frags[fi];
          const run = runs[frag.runIndex];
          let wc = 0;
          if (run && run.kind === 'text') {
            wc = countFragmentWords(frag.text);
          } else if (run && run.kind !== 'break') {
            // Non-text runs (code chip, mention) count as 1 unit.
            wc = 1;
          }
          if (wc > 0 && cursor + wc > frontier) {
            offsetsForLine ??= new Array<number | undefined>(frags.length);
            offsetsForLine[fi] = cursor;
          }
          cursor += wc;
          lineWords += wc;
        }

        // Also reuse the previous line when neither frame needs streaming spans
        // and the content is identical.
        if (
          prev !== undefined &&
          prev.fragWordOffsets === undefined &&
          offsetsForLine === undefined &&
          lineContentEqual(prev, line, lineHeight, runs, variant, blockId)
        ) {
          prev.wordCount = lineWords;
          nextRendered[li] = prev;
        } else {
          nextRendered[li] = buildRenderedLine(
            line,
            lineHeight,
            runs,
            variant,
            blockId,
            offsetsForLine,
            frontier,
            lineWords
          );
        }
      }

      prevRendered = nextRendered;
      return { lines: nextRendered, totalWords: cursor, blockId };
    }
  );

  // After each streaming render commits, advance the frontier so the next
  // chunk only animates words appended after this render.
  createEffect(() => {
    if (!streamAnim?.streaming()) return;
    const d = rendered();
    streamAnim.frontier.set(d.blockId, d.totalWords);
  });

  return (
    <BlockFrame layout={props.block}>
      <Show when={props.block.quoteRail}>
        <ProseQuoteRail left={(props.block.lines[0]?.left ?? 18) - 10} />
      </Show>
      <Show when={props.block.bullet}>{(bullet) => <ProseBullet bullet={bullet()} />}</Show>
      <For each={rendered().lines}>{(entry) => <ProseLine entry={entry} />}</For>
    </BlockFrame>
  );
}
