/**
 * Invariants report 2: bounded exhaustive check of the session machine (see machine.model.ts)
 * and a conformance test that replays random model traces against the real SessionCell.
 *
 * The invariants this file asserts HOLD within the bounds. Issue #3614 added the queue laws:
 * QO (queued prompts leave the queue in queue order) and T6 (no queued prompt waits while the
 * session is idle and able to send it). Issue #3623 added T7 (no permission request outlives
 * the activity that made it).
 */
import { noopLogger } from '@emdash/shared/logger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import { SessionCell } from '#runtimes/acp/node/session/cell';
import {
  DEFAULT_BOUNDS,
  explore,
  initialModel,
  type ModelState,
  successors,
  type Transition,
} from './machine.model';

const HOLDING = [
  'T1-closed-absorbing',
  'T2-turn-index-monotone',
  'T2-fresh-turn-id',
  'T3-one-turn-in-flight',
  'T3-in-flight-iff-working',
  'T4-queue-ids-unique',
  'T4-prompt-conservation',
  'T5-sent-prompt-starts',
  'T5-sent-prompt-starts(activation)',
  'QO-queue-order',
  'T6-no-stuck-queue',
  'T6-agent-turn-ends',
  'T7-permission-within-activity',
  'T8-permission-answered-once',
  'T9-closed-no-pending-permission',
  'T10-agent-turn-only-when-ready',
  'T11-closed-idle',
];

describe('session machine: exhaustive within bounds', () => {
  it.each([
    DEFAULT_BOUNDS,
    { maxPrompts: 3, maxPerms: 2, maxBg: 2 },
    { maxPrompts: 4, maxPerms: 1, maxBg: 1 },
  ])(
    'holds T1–T11 and QO in every reachable state for %o',
    (bounds) => {
      const result = explore(bounds);
      expect(result.states).toBeGreaterThan(1000);
      for (const invariant of HOLDING) {
        expect(result.counterexamples.get(invariant)?.join(' → '), invariant).toBeUndefined();
      }
    },
    // Seconds of CPU, more while the other suites run next to it.
    30_000
  );
});

// ---------------------------------------------------------------- conformance

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type PendingTurn = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

class Harness {
  readonly agent = new FakeAcpAgent();
  readonly cell: SessionCell;
  readonly turns: PendingTurn[] = [];
  readonly permissionIds: string[] = []; // model rN → cell requestId
  runningAgents: string[] = [];
  private agentSeq = 0;

  constructor() {
    this.agent.prompt = vi.fn().mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          this.turns.push({ resolve, reject });
        })
    );
    this.cell = new SessionCell({
      conversationId: 'conv-model',
      providerId: 'claude',
      acpSessionId: 'session-1',
      agent: this.agent,
      resolveAttachment: vi.fn().mockResolvedValue({ data: '', mimeType: 'image/png' }),
      logger: noopLogger,
    });
  }

  async act(label: string): Promise<void> {
    const [name, arg] = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(label)!.slice(1);
    const cell = this.cell;
    switch (name) {
      case 'sessionReady':
        cell.applySessionReady();
        break;
      case 'prompt':
        void cell.prompt({ text: arg }, { id: arg, onAccepted: () => {}, resolvedAttachments: [] });
        break;
      case 'promptQueuePlacement': {
        // SessionManager.runPrompt with placement 'queue'.
        const state = cell.sessionState;
        if (state.lifecycle !== 'ready' || state.isGenerating || state.queuedPrompts.length > 0) {
          cell.queuePrompt({ text: arg }, arg);
        } else {
          void cell.prompt(
            { text: arg },
            { id: arg, onAccepted: () => {}, resolvedAttachments: [] }
          );
        }
        break;
      }
      case 'cancel':
        void cell.cancel();
        break;
      case 'remove':
        cell.removeQueuedPrompt(arg);
        break;
      case 'edit':
        cell.editQueuedPrompt(arg, { text: arg });
        break;
      case 'reorder':
        cell.reorderQueue(arg.split(','));
        break;
      case 'resolvePermission':
        cell.resolvePermission(this.permissionIds[Number(arg.slice(1))], 'allow');
        break;
      case 'promptResult': {
        const turn = this.turns.shift()!;
        if (arg === 'error') turn.reject(new Error('prompt failed'));
        else turn.resolve({ stopReason: arg });
        break;
      }
      case 'idleAgentMessage':
        cell.push({ kind: 'message', role: 'assistant', messageId: null, text: 'unprompted' });
        break;
      case 'quiesceTimer':
        vi.advanceTimersByTime(250);
        break;
      case 'backgroundAgentStarts': {
        const id = `agent-${this.agentSeq++}`;
        this.runningAgents.push(id);
        cell.push({
          kind: 'subagent',
          toolCallId: `tool-${id}`,
          agentId: id,
          title: 'Background agent',
          status: 'in_progress',
          parentToolCallId: null,
          background: true,
        });
        break;
      }
      case 'backgroundAgentFinishes':
        cell.push({
          kind: 'subagent_update',
          agentId: this.runningAgents.shift()!,
          status: 'completed',
        });
        break;
      case 'childSessionEnds':
        cell.push({ kind: 'subagent_session', sessionId: `child-${arg}`, state: 'idle' });
        break;
      case 'permissionRequest':
      case 'childPermissionRequest': {
        const before = cell.machine.pendingPermissions.length;
        void cell.requestPermission({
          sessionId: name === 'permissionRequest' ? 'session-1' : `child-${arg}`,
          toolCall: { toolCallId: `tc-${arg}`, title: 'perm' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        });
        // A request nobody waits for is cancelled at once and never becomes pending.
        const pending = cell.machine.pendingPermissions;
        this.permissionIds.push(pending.length > before ? pending.at(-1)!.requestId : '');
        break;
      }
      case 'processClosed':
        cell.processClosed(1);
        break;
      default:
        throw new Error(`unmapped model action ${label}`);
    }
    // Let sendPromptInternal reach agent.prompt and settle answered turns.
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  }

  observe(model: ModelState) {
    const m = this.cell.machine.current();
    if (model.m.backgroundAgentCount === 0) this.runningAgents = [];
    return {
      phase: m.phase.kind,
      queue: m.queuedPrompts.map((p) => p.id),
      pending: m.pendingPermissions.map((p) => this.permissionIds.indexOf(p.requestId)),
      agentTurnActive: m.agentTurnActive,
      backgroundAgentCount: m.backgroundAgentCount,
      // The prompts the provider received, in order (each prompt's text is its model id).
      providerPrompts: vi
        .mocked(this.agent.prompt)
        .mock.calls.map(([request]) =>
          request.prompt
            .map((block: { type: string; text?: string }) =>
              block.type === 'text' ? (block.text ?? '') : ''
            )
            .join('')
        ),
    };
  }
}

function expected(model: ModelState) {
  return {
    phase: model.m.phase.kind,
    queue: model.m.queuedPrompts.map((p) => p.id),
    pending: model.m.pendingPermissions.map((p) => Number(p.requestId.slice(1))),
    agentTurnActive: model.m.agentTurnActive,
    backgroundAgentCount: model.m.backgroundAgentCount,
    providerPrompts: model.started,
  };
}

const SEEDS = 300;
const DEPTH = 25;

describe('session machine model conforms to SessionCell', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it(`agrees on ${SEEDS} seeded random traces of depth ${DEPTH}`, async () => {
    const bounds = { maxPrompts: 4, maxPerms: 3, maxBg: 2 };
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const random = mulberry32(seed);
      const harness = new Harness();
      let model = initialModel();
      // Conformance starts after a fresh activation (prepareActivation is covered by the
      // cell's own tests); the exhaustive search above also covers the activation phase.
      const ready = successors(model, bounds).find((t) => t.label === 'sessionReady')!;
      model = ready.next;
      await harness.act('sessionReady');
      const trail: string[] = ['sessionReady'];
      for (let step = 0; step < DEPTH; step += 1) {
        const options: Transition[] = successors(model, bounds).filter(
          // Process exit ends a trace; keep it rare so traces stay long.
          (t) => t.label !== 'processClosed' || random() < 0.05
        );
        if (options.length === 0) break;
        const t = options[Math.floor(random() * options.length)];
        trail.push(t.label);
        model = t.next;
        await harness.act(t.label);
        expect(harness.observe(model), `seed ${seed}: ${trail.join(' → ')}`).toEqual(
          expected(model)
        );
      }
      harness.cell.dispose();
    }
  });
});
