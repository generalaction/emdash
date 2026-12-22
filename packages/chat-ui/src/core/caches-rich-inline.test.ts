/**
 * caches-rich-inline.test.ts — concise public-API regression tests for the
 * bounded rich-inline measurement cache in createSharedCaches() / createChatCaches().
 *
 * @vitest-environment jsdom
 */

import type { PreparedRichInline, RichInlineItem } from '@chenglou/pretext/rich-inline';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FakePrepared = PreparedRichInline & {
  readonly callId: number;
  readonly fontGeneration: number;
};

const pretextMocks = vi.hoisted(() => {
  let callCount = 0;
  let fontGeneration = 1;

  const prepareRichInline = vi.fn((_items: RichInlineItem[]): PreparedRichInline => {
    callCount += 1;
    return { callId: callCount, fontGeneration } as unknown as FakePrepared;
  });

  const clearCache = vi.fn();

  return {
    prepareRichInline,
    clearCache,
    setFontGeneration: (gen: number) => {
      fontGeneration = gen;
    },
    reset() {
      callCount = 0;
      fontGeneration = 1;
      prepareRichInline.mockClear();
      clearCache.mockClear();
    },
  };
});

vi.mock('@chenglou/pretext', () => ({ clearCache: pretextMocks.clearCache }));
vi.mock('@chenglou/pretext/rich-inline', () => ({
  prepareRichInline: pretextMocks.prepareRichInline,
}));

import { createChatCaches, createSharedCaches } from './caches';

const BODY_FONT = '400 14px Inter Variable, sans-serif';
const BOLD_FONT = '600 14px Inter Variable, sans-serif';
const STYLED_PLAIN = '400 14px "Inter Variable", -apple-system, sans';
const STYLED_BOLD = '600 14px "Inter Variable", -apple-system, sans';
const STYLED_CODE = '400 13px "JetBrains Mono", monospace';

function textItem(text: string, font = BODY_FONT): RichInlineItem[] {
  return [{ text, font }];
}

function padded(tag: string, len: number): RichInlineItem[] {
  const prefix = `${tag}:`;
  return textItem(prefix + 'x'.repeat(Math.max(0, len - prefix.length)));
}

/** 5-run styled row serializing to exact 404 weight full (648 rows = 261,792; 649 = 262,196). */
function styledRow(
  id: number,
  mode: 'half' | 'full' | 'len47' | 'len48' = 'full',
  prefix = 'Job'
): RichInlineItem[] {
  const n = String(id).padStart(4, '0');
  if (mode === 'len47') {
    return [
      { text: `${prefix} ${n}: `, font: STYLED_PLAIN },
      { text: 'passed', font: STYLED_BOLD },
      { text: ` validation for \`batch_${n}`, font: STYLED_PLAIN },
    ];
  }
  if (mode === 'len48') {
    return [
      { text: `${prefix} ${n}: `, font: STYLED_PLAIN },
      { text: 'passed', font: STYLED_BOLD },
      { text: ' validation for ', font: STYLED_PLAIN },
      { text: `batch_${n}`, font: STYLED_CODE, extraWidth: 6 },
    ];
  }
  return [
    { text: `${prefix} ${n}: `, font: STYLED_PLAIN },
    { text: 'passed', font: STYLED_BOLD },
    { text: ' validation for ', font: STYLED_PLAIN },
    { text: `batch_${n}`, font: STYLED_CODE, extraWidth: 6 },
    {
      text: mode === 'half' ? ' afte' : ' after retrying the pending records in the staging queue.',
      font: STYLED_PLAIN,
    },
  ];
}

function countMisses(
  caches: ReturnType<typeof createSharedCaches>,
  list: RichInlineItem[][]
): number {
  const before = pretextMocks.prepareRichInline.mock.calls.length;
  for (const item of list) caches.prepareRichInline(item);
  return pretextMocks.prepareRichInline.mock.calls.length - before;
}

describe('createSharedCaches().prepareRichInline bounded weighted cache', () => {
  beforeEach(() => {
    pretextMocks.reset();
  });

  it('reuses identical items, isolates bundles, and distinguishes style/break/extraWidth/Unicode', () => {
    const c1 = createSharedCaches();
    const c2 = createChatCaches();
    const variants: RichInlineItem[][] = [
      [{ text: 'token', font: BODY_FONT }],
      [{ text: 'token', font: BOLD_FONT }],
      [{ text: 'token', font: BODY_FONT, break: 'normal' }],
      [{ text: 'token', font: BODY_FONT, break: 'never' }],
      [{ text: 'token', font: BODY_FONT, extraWidth: 0 }],
      [{ text: 'token', font: BODY_FONT, extraWidth: 12 }],
      [
        { text: 'to', font: BODY_FONT },
        { text: 'ken', font: BODY_FONT },
      ],
      [
        { text: 'tok', font: BODY_FONT },
        { text: 'en', font: BODY_FONT },
      ],
      [{ text: '🚀 日本語 café — résumé', font: BODY_FONT }],
    ];

    const refs = variants.map((v) => c1.prepareRichInline(v));
    expect(pretextMocks.prepareRichInline).toHaveBeenCalledTimes(variants.length);
    expect(new Set(refs).size).toBe(variants.length);
    for (let i = 0; i < variants.length; i++) {
      expect(c1.prepareRichInline(variants[i]!)).toBe(refs[i]);
    }
    expect(pretextMocks.prepareRichInline).toHaveBeenCalledTimes(variants.length);
    expect(c2.prepareRichInline(variants[0]!)).not.toBe(refs[0]);
  });

  it('bounds normal/large tiers, isolates long growing paragraphs, and bypasses over-budget keys', () => {
    const caches = createSharedCaches();

    // Warm normal entries (weight ~120 each).
    const warmNormal = Array.from({ length: 120 }, (_, i) => textItem(`warm-turn-${i}: summary`));
    for (const item of warmNormal) caches.prepareRichInline(item);

    // Growing single paragraph crossing into the large tier (1,025..65,536) must not evict normal entries.
    let growing = '';
    for (let i = 0; i < 160; i++) {
      growing += `M${String(i).padStart(4, '0')}: the lazy dog sleeps `;
      caches.prepareRichInline(textItem(growing));
    }
    const finalParagraph = textItem(growing);
    expect(countMisses(caches, warmNormal)).toBe(0);
    expect(countMisses(caches, [finalParagraph, finalParagraph])).toBe(0);

    // Over-budget entry (> 65,536 weight) bypasses both tiers without evicting warm entries.
    const oversized = padded('oversized', 66_000);
    const o1 = caches.prepareRichInline(oversized);
    const o2 = caches.prepareRichInline(oversized);
    expect(o2).not.toBe(o1);
    expect(countMisses(caches, [warmNormal[0]!, finalParagraph])).toBe(0);

    // Large tier itself is bounded: filling > 65,536 of distinct large items evicts earlier ones.
    const largeItems = Array.from({ length: 6 }, (_, i) => padded(`large-${i}`, 20_000));
    for (const item of largeItems) caches.prepareRichInline(item);
    expect(countMisses(caches, [largeItems[0]!])).toBe(1);
    expect(countMisses(caches, [largeItems[5]!])).toBe(0);

    // Normal tier itself is bounded: > 262,144 of distinct normal items evicts old normal entries.
    const churn = Array.from({ length: 700 }, (_, i) => padded(`norm-${i}`, 600));
    for (const item of churn) caches.prepareRichInline(item);
    expect(countMisses(caches, [warmNormal[0]!])).toBe(1);
  });

  it('avoids an all-entry miss cliff across the single-character 649 styled boundary', () => {
    const caches = createSharedCaches();
    const userKey = textItem('STREAM 41');
    const base648 = Array.from({ length: 648 }, (_, i) => styledRow(i + 1, 'full'));
    caches.prepareRichInline(userKey);
    for (const row of base648) caches.prepareRichInline(row);

    // 649 at len47 fits within 262,144; len48 closes the code span and crosses the boundary.
    const scan47 = [userKey, ...base648, styledRow(649, 'len47')];
    const scan48 = [userKey, ...base648, styledRow(649, 'len48')];
    countMisses(caches, scan47);
    expect(countMisses(caches, scan47)).toBeLessThanOrEqual(10);

    countMisses(caches, scan48);
    expect(countMisses(caches, scan48)).toBeLessThanOrEqual(10);
    expect(countMisses(caches, scan48)).toBeLessThanOrEqual(10);

    // Growing through 660 keeps >= 90% hit rate instead of collapsing to 0%.
    const active = [...base648];
    let calls = 0;
    let misses = 0;
    for (let i = 649; i <= 660; i++) {
      for (const mode of ['half', 'full'] as const) {
        const pass = [userKey, ...active, styledRow(i, mode)];
        calls += pass.length;
        misses += countMisses(caches, pass);
      }
      active.push(styledRow(i, 'full'));
    }
    expect(1 - misses / calls).toBeGreaterThanOrEqual(0.9);
  });

  it('rapidly adapts to a disjoint stream that fits in budget and can return to the prior stream', () => {
    const caches = createSharedCaches();

    // Warm stream A (602 styled rows, fits within 262,144).
    const streamA = Array.from({ length: 602 }, (_, i) => styledRow(i + 1, 'full', 'A'));
    for (const row of streamA) caches.prepareRichInline(row);
    expect(countMisses(caches, streamA)).toBe(0);

    // Switch to disjoint stream B (600 cold rows + 20 half-line streaming updates through 610).
    const streamB = Array.from({ length: 600 }, (_, i) => styledRow(i + 3001, 'full', 'B'));
    for (const row of streamB) caches.prepareRichInline(row);

    let totalCalls = 0;
    let totalMisses = 0;
    let lastUpdateMisses = 0;
    for (let i = 601; i <= 610; i++) {
      for (const mode of ['half', 'full'] as const) {
        const pass = [...streamB, styledRow(i + 3000, mode, 'B')];
        totalCalls += pass.length;
        lastUpdateMisses = countMisses(caches, pass);
        totalMisses += lastUpdateMisses;
      }
      streamB.push(styledRow(i + 3000, 'full', 'B'));
    }
    expect(1 - totalMisses / totalCalls).toBeGreaterThanOrEqual(0.9);
    expect(lastUpdateMisses).toBeLessThanOrEqual(10);

    // Returning from B back to A warms back down geometrically (no permanent starvation).
    let returnMisses = streamA.length;
    for (let pass = 0; pass < 10; pass++) {
      returnMisses = countMisses(caches, streamA);
    }
    expect(returnMisses).toBeLessThanOrEqual(20);
  });

  it('invalidates both tiers and pretext internals on clearTextMeasure() and restores capacity', () => {
    const caches = createSharedCaches();
    const normal = textItem('font-check-normal');
    const large = padded('font-check-large', 4_000);

    const n1 = caches.prepareRichInline(normal) as FakePrepared;
    const l1 = caches.prepareRichInline(large) as FakePrepared;
    expect(n1.fontGeneration).toBe(1);
    expect(l1.fontGeneration).toBe(1);

    pretextMocks.setFontGeneration(2);
    caches.clearTextMeasure();
    expect(pretextMocks.clearCache).toHaveBeenCalledTimes(1);

    const n2 = caches.prepareRichInline(normal) as FakePrepared;
    const l2 = caches.prepareRichInline(large) as FakePrepared;
    expect(n2).not.toBe(n1);
    expect(l2).not.toBe(l1);
    expect(n2.fontGeneration).toBe(2);
    expect(l2.fontGeneration).toBe(2);
    expect(caches.prepareRichInline(normal)).toBe(n2);
    expect(caches.prepareRichInline(large)).toBe(l2);

    // Post-clear normal tier retains full working-set capacity.
    const fresh = Array.from({ length: 400 }, (_, i) => styledRow(i + 1, 'full', 'PostClear'));
    for (const row of fresh) caches.prepareRichInline(row);
    expect(countMisses(caches, fresh)).toBe(0);
  });
});
