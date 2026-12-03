// Laws over flattenTier: every transcript item's content is emitted exactly once and in order,
// adjacent reasoning collapses into one group without dropping or duplicating a step, group
// roles are stamped consistently, splitting the transcript into a committed and an active tier
// at any turn boundary yields the same units as flattening it in one pass, and an active turn
// shows the working indicator iff the agent has produced nothing in it yet.
// Guards: 99e75742c3 (#3313) render monitor events as passive notifications; only its one-line
//   `shouldShowWorking` hunk in flatten.ts (a notification no longer hides the working
//   indicator), not the ACP reducer, Claude transform or notification row
import type { ItemSegmenter, Margin, RenderUnit, SegmentCtx, SegmentItem } from '@core/units';
import { unit } from '@core/units';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ChatItem, ThinkingGroupItem, TranscriptTurn } from '@/model';
import { flattenTier } from './flatten';

type ItemKind = 'user' | 'assistant' | 'notification' | 'thinking' | 'tool';

/** Messages split into 1–3 units (like markdown blocks); everything else is one unit. */
function messageUnits(item: SegmentItem): RenderUnit[] {
  const count = item.kind === 'message' ? (item.text.length % 3) + 1 : 1;
  return Array.from({ length: count }, (_, i) => unit(item.kind, item, item, { key: `b${i}` }));
}

const SEGMENTERS: Record<string, ItemSegmenter> = Object.fromEntries(
  ['message', 'notification', 'thinking', 'thinking-group', 'tool', 'working', 'turn-outcome'].map(
    (kind) => [kind, { kind, segment: messageUnits }]
  )
);

const MARGINS: Record<string, { margin: Margin }> = {
  message: { margin: { top: 8, bottom: 8 } },
  notification: { margin: { top: 2, bottom: 5 } },
  thinking: { margin: { top: 6, bottom: 6 } },
  'thinking-group': { margin: { top: 6, bottom: 6 } },
  tool: { margin: { top: 4, bottom: 3 } },
  working: { margin: { top: 7, bottom: 0 } },
  'turn-outcome': { margin: { top: 1, bottom: 9 } },
};

function ctx(active: boolean): SegmentCtx {
  return {
    caches: {},
    expanded: () => false,
    active,
    plan: () => null,
    pendingToolCallIds: () => new Set<string>(),
    terminalOutput: () => null,
  } as unknown as SegmentCtx;
}

/** The generator kind each item was made from, so the oracle never inspects ChatItem fields. */
const KIND_OF = new WeakMap<ChatItem, ItemKind>();

function makeItem(kind: ItemKind, id: string, seq: number, text: string): ChatItem {
  const item = makeItemOf(kind, id, seq, text);
  KIND_OF.set(item, kind);
  return item;
}

function makeItemOf(kind: ItemKind, id: string, seq: number, text: string): ChatItem {
  switch (kind) {
    case 'user':
    case 'assistant':
      return { kind: 'message', id, seq, role: kind, text };
    case 'notification':
      return { kind: 'notification', id, seq, title: 'Monitor', text };
    case 'thinking':
      return { kind: 'thinking', id, seq, status: 'done', text, startedAt: 0 };
    case 'tool':
      return { kind: 'tool', id, name: 'bash', status: 'done' } as ChatItem;
  }
}

const itemKindArb = fc.constantFrom<ItemKind>(
  'user',
  'assistant',
  'notification',
  'thinking',
  'thinking',
  'tool'
);

const turnsArb = fc
  .array(
    fc.record({
      items: fc.array(fc.tuple(itemKindArb, fc.string({ maxLength: 4 })), { maxLength: 6 }),
      outcome: fc.constantFrom(undefined, 'done', 'cancelled', 'error'),
    }),
    { maxLength: 5 }
  )
  .map((specs) =>
    specs.map(({ items, outcome }, t): TranscriptTurn => ({
      id: `t${t}`,
      seq: t,
      initiator: items[0]?.[0] === 'user' ? 'user' : 'agent',
      items: items.map(([kind, text], i) =>
        makeItem(kind, `t${t}.${i}`, i, text)
      ) as TranscriptTurn['items'],
      ...(outcome ? { outcome: { kind: outcome } as TranscriptTurn['outcome'] } : {}),
    }))
  );

/** Consecutive units that came from one segment() call. */
function groups(units: readonly RenderUnit[]): RenderUnit[][] {
  const out: RenderUnit[][] = [];
  for (const u of units) {
    const last = out.at(-1);
    if (last && last[0].groupId === u.groupId) last.push(u);
    else out.push([u]);
  }
  return out;
}

/**
 * Whether an item is something the agent produced in its turn (foreground content). From the
 * transcript model, not the implementation: the agent's reply text, its reasoning and its tool
 * calls are its work; the user's own prompt opens the turn and a monitor notification is a
 * passive notice appended to it (#3313), so neither means the agent has started.
 */
const AGENT_OUTPUT: Readonly<Record<ItemKind, boolean>> = {
  user: false,
  notification: false,
  assistant: true,
  thinking: true,
  tool: true,
};

const strip = (units: readonly RenderUnit[]) =>
  units.map(({ id, kind, groupRole, gapBefore }) => ({ id, kind, groupRole, gapBefore }));

describe('flattenTier (property)', () => {
  it(
    'for every transcript, each item is emitted exactly once and in transcript order, every ' +
      'maximal run of 2+ reasoning steps is one group holding exactly that run, and group ' +
      'roles are solo/first..last',
    () => {
      fc.assert(
        fc.property(turnsArb, fc.boolean(), (turns, active) => {
          const units = flattenTier(turns, ctx(active), SEGMENTERS, MARGINS);
          expect(new Set(units.map((u) => u.id)).size).toBe(units.length);

          const emitted: string[] = [];
          for (const group of groups(units)) {
            const roles = group.map((u) => u.groupRole);
            expect(roles).toEqual(
              group.length === 1
                ? ['solo']
                : ['first', ...roles.slice(1, -1).map(() => 'middle'), 'last']
            );
            const head = group[0];
            if (head.kind === 'working' || head.kind === 'turn-outcome') continue;
            if (head.kind === 'thinking-group') {
              const steps = (head.data as ThinkingGroupItem).steps;
              expect(steps.length).toBeGreaterThanOrEqual(2);
              emitted.push(...steps.map((step) => step.id));
            } else {
              emitted.push(head.itemId);
            }
          }
          expect(emitted).toEqual(turns.flatMap((turn) => turn.items.map((item) => item.id)));

          // Maximality: two single reasoning rows are never adjacent within one turn.
          const kindById = new Map(units.map((u) => [u.itemId, u.kind]));
          for (const turn of turns) {
            for (let i = 1; i < turn.items.length; i++) {
              const [a, b] = [turn.items[i - 1], turn.items[i]];
              if (a.kind === 'thinking' && b.kind === 'thinking') {
                expect(kindById.get(a.id)).toBeUndefined();
                expect(kindById.get(b.id)).toBeUndefined();
              }
            }
          }
        })
      );
    }
  );

  it(
    'for every transcript and every committed/active split at a turn boundary, flattening the ' +
      'two tiers (seamed by the last committed kind) equals flattening the whole transcript',
    () => {
      fc.assert(
        fc.property(turnsArb, fc.nat(), fc.boolean(), (turns, cut, active) => {
          const at = cut % (turns.length + 1);
          const c = ctx(active);
          const whole = flattenTier(turns, c, SEGMENTERS, MARGINS);
          const committed = flattenTier(turns.slice(0, at), c, SEGMENTERS, MARGINS);
          const live = flattenTier(turns.slice(at), c, SEGMENTERS, MARGINS, committed.at(-1)?.kind);
          expect(strip([...committed, ...live])).toEqual(strip(whole));
        })
      );
    }
  );

  it(
    'for every active turn, the working indicator is shown iff the turn has no foreground ' +
      'content yet (passive notifications and the user prompt do not count)',
    () => {
      fc.assert(
        fc.property(turnsArb, (turns) => {
          const units = flattenTier(turns, ctx(true), SEGMENTERS, MARGINS);
          for (const turn of turns) {
            const shown = units.some((u) => u.id === `${turn.id}:working#b0`);
            expect(shown, `working for ${turn.id}`).toBe(
              !(turn.items as ChatItem[]).some((item) => AGENT_OUTPUT[KIND_OF.get(item)!])
            );
          }
        })
      );
    }
  );
});
