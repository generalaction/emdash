/**
 * plain-text — extract a plain-text string from a Block.
 *
 * Used for a11y mirrors (sr-only) in message rows. Each block kind produces a
 * human-readable string without any markdown syntax or HTML.
 *
 * This module is PURE: no geometry, no pretext/fonts, no DOM imports.
 */

import type { Block, InlineRun } from './document';

function inlineRunText(run: InlineRun, lineBreak: string): string {
  if (run.kind === 'text') return run.text;
  if (run.kind === 'code') return run.text;
  if (run.kind === 'mention') return run.label;
  return lineBreak;
}

export function blockPlainText(block: Block): string {
  if (block.kind === 'prose') {
    const lineBreak =
      block.variant === 'body' || block.variant === 'quote' || block.variant === 'list-item'
        ? '\n'
        : '';
    return block.runs.map((run) => inlineRunText(run, lineBreak)).join('');
  }
  if (block.kind === 'code') return block.code;
  if (block.kind === 'mermaid') return block.source;
  if (block.kind === 'table') {
    const allRows = [block.header, ...block.rows];
    return allRows.map((row) => row.join(' | ')).join('\n');
  }
  return '';
}
