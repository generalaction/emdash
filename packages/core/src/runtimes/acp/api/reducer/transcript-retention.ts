import type { ToolNode, TranscriptItem, TranscriptTurn } from '../models/turns';
import { normalizeToolStructure } from './item-fold';
import type { ParserState } from './reducer';

export interface TranscriptLimits {
  turns: number;
  items: number;
  tools: number;
  characters?: number;
}

const itemSizes = new WeakMap<TranscriptItem, number>();
const turnSizes = new WeakMap<TranscriptTurn, { items: number; characters: number }>();

function itemSize(item: TranscriptItem): number {
  let size = itemSizes.get(item);
  if (size === undefined) {
    // Descendants have their own budget entries.
    const { children: _children, ...fields } = { children: undefined, ...item };
    size = JSON.stringify(fields).length;
    itemSizes.set(item, size);
  }
  return size;
}

function measureTurn(turn: TranscriptTurn, openItemId?: string) {
  const cached = turnSizes.get(turn);
  if (cached) return cached;
  const size = { items: 0, characters: 0 };
  function measure(items: readonly TranscriptItem[]): void {
    for (const item of items) {
      if (item.kind !== 'tool-group') {
        size.items++;
        if (item.id !== openItemId) size.characters += itemSize(item);
      }
      if ('children' in item && item.children?.length) measure(item.children);
    }
  }
  measure(turn.items);
  if (openItemId === undefined) turnSizes.set(turn, size);
  return size;
}

/** Bound a child parser's history while retaining the state needed to fold live updates. */
export function retainTranscript(
  state: ParserState,
  limits: TranscriptLimits,
  hasChildTranscript: (sessionId: string) => boolean
): ParserState {
  const { active, committed } = state.transcript;
  if (
    committed.length <= limits.turns &&
    state.toolOwners.size <= limits.tools &&
    state.agents.length <= limits.tools
  ) {
    const size = active
      ? measureTurn(active, state.segment.open?.itemId)
      : { items: 0, characters: 0 };
    let items = size.items;
    let characters = size.characters;
    for (const turn of committed) {
      const measured = measureTurn(turn);
      items += measured.items;
      characters += measured.characters;
    }
    if (items <= limits.items && characters <= (limits.characters ?? Infinity)) return state;
  }
  const pinnedChildren = new Set<string>();
  const pinnedCalls = new Set<string>();
  for (const agent of state.agents) {
    if (
      hasChildTranscript(agent.agentId) ||
      (agent.status === 'running' && state.subagentRowTurns.has(agent.agentId))
    ) {
      pinnedChildren.add(agent.agentId);
      pinnedCalls.add(agent.toolCallId);
    }
  }

  let itemsLeft = limits.items;
  let toolsLeft = limits.tools;
  let charactersLeft = limits.characters ?? Infinity;
  const retainedCalls = new Set<string>();
  const droppedCalls = new Set<string>();
  const retainedRows = new Set<string>();
  const retainedTurns = new Set<string>();
  const pinnedItems = new Set<string>();
  const pinnedTurns = new Set<string>();
  let planTurnId = state.planTurnId;

  const openItemId = state.segment.open?.itemId;
  const sizeOf = (item: TranscriptItem) =>
    limits.characters !== undefined && item.id !== openItemId ? itemSize(item) : 0;
  function reservePinned(items: readonly TranscriptItem[], live: boolean): boolean {
    let found = false;
    for (const item of items) {
      const children = 'children' in item ? item.children : undefined;
      const hasPinnedChild = children !== undefined && reservePinned(children, live);
      const toolId = 'toolCallId' in item ? item.toolCallId : undefined;
      const pinned =
        hasPinnedChild ||
        (item.kind === 'subagent-session' && pinnedChildren.has(item.sessionId)) ||
        (toolId !== undefined && pinnedCalls.has(toolId)) ||
        (live &&
          (item.id === openItemId ||
            (item.kind === 'message' && item.role === 'user') ||
            ('status' in item && item.status === 'running' && toolId !== undefined)));
      if (!pinned) continue;
      found = true;
      pinnedItems.add(item.id);
      if (item.kind !== 'tool-group') {
        itemsLeft--;
        charactersLeft -= sizeOf(item);
      }
      if (toolId !== undefined && state.toolOwners.has(toolId) && !retainedCalls.has(toolId)) {
        retainedCalls.add(toolId);
        toolsLeft--;
      }
    }
    return found;
  }
  if (active) reservePinned(active.items, true);
  for (const turn of committed) {
    if (reservePinned(turn.items, false)) pinnedTurns.add(turn.id);
  }

  function trimItems<T extends TranscriptItem | ToolNode>(items: T[], keepTurn: boolean): T[] {
    const newestFirst: T[] = [];
    let changed = false;
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index];
      const toolId = 'toolCallId' in item ? item.toolCallId : undefined;
      const ownsCall = toolId !== undefined && state.toolOwners.has(toolId);
      const pinned = pinnedItems.has(item.id);
      const group = item.kind === 'tool-group';
      const size = group ? 0 : sizeOf(item);
      const withinBudget =
        keepTurn &&
        itemsLeft > 0 &&
        size <= charactersLeft &&
        (!ownsCall || retainedCalls.has(toolId) || toolsLeft > 0);
      const keep = pinned || group || withinBudget;
      if (keep && !group && !pinned) {
        itemsLeft--;
        charactersLeft -= size;
        if (ownsCall && !retainedCalls.has(toolId)) {
          retainedCalls.add(toolId);
          toolsLeft--;
        }
      }
      const children = 'children' in item ? item.children : undefined;
      const retainedChildren = children?.length ? trimItems(children, keep && keepTurn) : children;
      if (!keep || (group && !retainedChildren?.length)) {
        if (ownsCall) droppedCalls.add(toolId);
        if (item.kind === 'create-plan-tool-call') planTurnId = null;
        changed = true;
        continue;
      }
      if (item.kind === 'subagent-session') retainedRows.add(item.sessionId);
      if (retainedChildren !== children) {
        newestFirst.push({ ...item, children: retainedChildren });
        changed = true;
      } else {
        newestFirst.push(item);
      }
    }
    return changed ? newestFirst.reverse() : items;
  }

  const trimTurn = (turn: TranscriptTurn, keepTurn: boolean) => {
    const items = trimItems(turn.items, keepTurn);
    return items === turn.items ? turn : { ...turn, items: normalizeToolStructure(items, turn.id) };
  };
  const nextActive = active && trimTurn(active, true);
  if (nextActive) retainedTurns.add(nextActive.id);
  const history: TranscriptTurn[] = [];
  let historyChanged = false;
  let turnsLeft = limits.turns - pinnedTurns.size;
  for (let index = committed.length - 1; index >= 0; index--) {
    const turn = committed[index];
    const pinned = pinnedTurns.has(turn.id);
    const keepTurn = index >= committed.length - limits.turns && (pinned || turnsLeft > 0);
    const next = trimTurn(turn, keepTurn);
    // Keep the latest committed sequence even if all of its rows were trimmed.
    if (next.items.length || (keepTurn && next === turn) || index === committed.length - 1) {
      retainedTurns.add(turn.id);
      if (!pinned) turnsLeft--;
      history.push(next);
      if (next === turn) continue;
    }
    historyChanged = true;
  }

  // Owner records for suppressed calls have no rendered row. They share the tool budget.
  const toolOwners = new Map(state.toolOwners);
  for (const [id, owner] of [...toolOwners].reverse()) {
    if (retainedCalls.has(id)) continue;
    if (retainedTurns.has(owner.turnId) && !droppedCalls.has(id) && toolsLeft > 0) {
      toolsLeft--;
    } else {
      toolOwners.delete(id);
    }
  }
  const subagentRowTurns = new Map(
    [...state.subagentRowTurns].filter(([id]) => retainedRows.has(id))
  );
  const agents = state.agents.filter(
    (agent, index) =>
      retainedRows.has(agent.agentId) ||
      toolOwners.has(agent.toolCallId) ||
      (agent.launchTurnId === null &&
        !state.subagentRowTurns.has(agent.agentId) &&
        index >= state.agents.length - limits.tools)
  );
  if (
    !historyChanged &&
    nextActive === active &&
    toolOwners.size === state.toolOwners.size &&
    agents.length === state.agents.length
  ) {
    return state;
  }
  return {
    ...state,
    transcript: { active: nextActive, committed: historyChanged ? history.reverse() : committed },
    historyRevision: state.historyRevision + Number(historyChanged),
    toolOwners,
    subagentRowTurns,
    agents,
    planTurnId: planTurnId && retainedTurns.has(planTurnId) ? planTurnId : null,
  };
}
