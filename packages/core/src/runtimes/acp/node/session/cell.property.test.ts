/**
 * Property (model-based): the real SessionCell behaves like the session-machine model in
 * `../machine/machine.model.ts` for every sequence of user, provider and lifecycle actions, and
 * the model's safety invariants hold in every state it reaches.
 *
 * Actions:
 * - activation: an initial queue, then a fresh start or a replayed load (prepareActivation);
 * - user actions: prompt, queued prompt, cancel, edit / remove / reorder a queued prompt,
 *   answer a permission;
 * - provider events: answer a prompt (end_turn, cancelled, error), speak unprompted, quiesce
 *   timer, start / finish a background agent (a subagent call, a running ACP child session, or
 *   a nested child of a child), request a permission (on the conversation's session or a
 *   child's), end the child that asked, process exit;
 * - teardown: dispose, after which only late prompt answers can still arrive.
 *
 * After every action the property compares phase, queue ids, pending permission ids, agent
 * activity, background-agent count, the number of `session/prompt` calls and the
 * acceptance callbacks against the model. It also checks the model invariants T1 (closed is
 * final), T2 (fresh turn ids), T3 (one turn in flight, in flight iff working), T4 (no prompt
 * lost or duplicated), T5 and QO (queued prompts start in queue order), T6 (an idle session has
 * no stuck queue), T7 (no permission request outlives the activity that made it), T8 (a
 * permission is answered once), T9, T10 and T11 (a closed session is idle). The model reuses the real
 * `decide`/`evolve`, so these invariants, the provider call count and the law that a prompt to
 * an idle session starts at once are the independent oracles: a machine that queued every
 * prompt, or never dequeued, fails them.
 *
 * Guards (each shown to fail when the defect is put back):
 * - 8025b16fd6 (#3310) a prompt answer arriving after teardown ended the turn and threw
 *   (`git revert` applies)
 * - 9ad938a99b (#3510) a running nested subagent did not keep the conversation working
 *   (mutation: drop `runningNestedCount()` from the running count)
 * - 56944de99d (#3266) startup let an initial prompt start before the activation was committed
 *   (mutation: ignore `preparedPromptEffects`)
 * - a57f887cb3 (#3144) a prompt was acknowledged before the session had accepted or queued it
 *   (mutation: acknowledge before dispatch)
 */
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { PromptInput } from '#runtimes/acp/api';
import { FakeAcpAgent } from '#runtimes/acp/node/acp-test-support';
import {
  checkState,
  initialModel,
  type ModelBounds,
  type ModelState,
  successors,
} from '#runtimes/acp/node/machine/machine.model';
import { SessionCell } from './cell';

const BOUNDS: ModelBounds = { maxPrompts: 4, maxPerms: 3, maxBg: 2 };
const HOLDING = new Set([
  'T1-closed-absorbing',
  'T2-turn-index-monotone',
  'T2-fresh-turn-id',
  'T3-one-turn-in-flight',
  'T3-in-flight-iff-working',
  'T4-queue-ids-unique',
  'T4-prompt-conservation',
  'T7-permission-within-activity',
  'T8-permission-answered-once',
  'T9-closed-no-pending-permission',
  'T10-agent-turn-only-when-ready',
  'T11-closed-idle',
  'QO-queue-order',
  'T6-no-stuck-queue',
  'T6-agent-turn-ends',
]);
/** Liveness laws that do not apply once the activation is torn down. */
const LIVE_ONLY = new Set(['T6-no-stuck-queue', 'T6-agent-turn-ends']);

type PendingTurn = { resolve: (v: unknown) => void; reject: (e: unknown) => void };

class Real {
  readonly agent = new FakeAcpAgent();
  readonly cell: SessionCell;
  readonly turns: PendingTurn[] = [];
  readonly permissionIds: string[] = [];
  readonly accepted = new Map<string, boolean>(); // prompt id → queued flag at acceptance
  readonly errors: unknown[] = [];
  private running: Array<{ kind: 'call' | 'child' | 'nested'; id: string }> = [];
  private seq = 0;
  private initialQueue: PromptInput[] = [];
  private sentBeforePrepare = 0;

  constructor(private readonly mode: 'call' | 'child' | 'nested') {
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

  private prompt(id: string): void {
    this.cell
      .prompt(
        { text: id },
        {
          id,
          onAccepted: ({ queued }) => {
            if (this.accepted.has(id)) this.errors.push(new Error(`${id} accepted twice`));
            this.accepted.set(id, queued);
            // The acknowledgment follows the session's decision: a queued prompt is already in
            // the queue, a sent one has already started its turn.
            const m = this.cell.machine.current();
            const inQueue = m.queuedPrompts.some((p) => p.id === id);
            const started = m.phase.kind === 'working' || m.phase.kind === 'cancelling';
            if (queued ? !inQueue : inQueue || !started) {
              this.errors.push(
                new Error(
                  `${id} acknowledged as ${queued ? 'queued' : 'sent'} before the session took it`
                )
              );
            }
          },
          resolvedAttachments: [],
        }
      )
      .catch((error: unknown) => this.errors.push(error));
  }

  private activate(resumed: boolean): void {
    this.sentBeforePrepare = vi.mocked(this.agent.prompt).mock.calls.length;
    const prepared = this.cell.prepareActivation(this.initialQueue, resumed);
    this.initialQueue = [];
    if (!prepared.success) throw new Error('prepareActivation failed');
    // Startup persists the initial queue before it lets the prepared prompts go: nothing may
    // reach the provider in between.
    const sent = vi.mocked(this.agent.prompt).mock.calls.length;
    if (sent > this.sentBeforePrepare || this.cell.machine.phase.kind === 'working') {
      this.errors.push(new Error('a prompt was sent before the activation was committed'));
    }
    prepared.data();
  }

  /** Initial prompts get runtime ids; the model names every prompt by its text. */
  private queuedId(text: string): string {
    return this.cell.machine.queuedPrompts.find((p) => p.text === text)?.id ?? text;
  }

  async act(label: string): Promise<void> {
    const [name, arg] = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(label)!.slice(1);
    const cell = this.cell;
    switch (name) {
      case 'initialQueue':
        this.initialQueue.push({ text: arg });
        break;
      case 'sessionReady':
        this.activate(false);
        break;
      case 'beginReplay':
        cell.beginReplay();
        break;
      case 'endReplay':
        this.activate(true);
        break;
      case 'prompt':
        this.prompt(arg);
        break;
      case 'promptQueuePlacement': {
        const state = cell.sessionState;
        if (state.lifecycle !== 'ready' || state.isGenerating || state.queuedPrompts.length > 0) {
          cell.queuePrompt({ text: arg }, arg);
          this.accepted.set(arg, true);
        } else {
          this.prompt(arg);
        }
        break;
      }
      case 'cancel':
        void cell.cancel();
        break;
      case 'remove':
        cell.removeQueuedPrompt(this.queuedId(arg));
        break;
      case 'edit':
        cell.editQueuedPrompt(this.queuedId(arg), { text: arg });
        break;
      case 'reorder':
        cell.reorderQueue(arg.split(',').map((text) => this.queuedId(text)));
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
        const id = `agent-${this.seq++}`;
        if (this.mode === 'nested') {
          // A child session that started a running child of its own: only the nested child
          // counts as background work of this conversation.
          cell.push({ kind: 'subagent_session', sessionId: `${id}-parent`, state: 'idle' });
          cell.pushSubagent(`${id}-parent`, {
            kind: 'subagent_session',
            sessionId: id,
            state: 'running',
          });
        } else if (this.mode === 'child') {
          // A running ACP child session announced on this conversation's own session.
          cell.push({ kind: 'subagent_session', sessionId: id, state: 'running' });
        } else {
          cell.push({
            kind: 'subagent',
            toolCallId: `tool-${id}`,
            agentId: id,
            title: 'Background agent',
            status: 'in_progress',
            parentToolCallId: null,
            background: true,
          });
        }
        this.running.push({ kind: this.mode, id });
        break;
      }
      case 'backgroundAgentFinishes': {
        const agent = this.running.shift()!;
        if (agent.kind === 'child') {
          cell.push({ kind: 'subagent_session', sessionId: agent.id, state: 'idle' });
        } else if (agent.kind === 'nested') {
          cell.pushSubagent(`${agent.id}-parent`, {
            kind: 'subagent_session',
            sessionId: agent.id,
            state: 'idle',
          });
        } else {
          cell.push({ kind: 'subagent_update', agentId: agent.id, status: 'completed' });
        }
        break;
      }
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
      case 'dispose':
        cell.dispose();
        break;
      default:
        throw new Error(`unmapped model action ${label}`);
    }
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }

  observe(model: ModelState) {
    const m = this.cell.machine.current();
    if (model.m.backgroundAgentCount === 0) this.running = [];
    return {
      phase: m.phase.kind,
      // Initial prompts reach the machine at prepareActivation; until then they wait here.
      queue: [...this.initialQueue.map((p) => p.text), ...m.queuedPrompts.map((p) => p.text)],
      pending: m.pendingPermissions.map((p) => this.permissionIds.indexOf(p.requestId)),
      agentTurnActive: m.agentTurnActive,
      backgroundAgentCount: m.backgroundAgentCount,
      providerPrompts: vi.mocked(this.agent.prompt).mock.calls.map(([r]) => r.prompt[0]?.text),
      errors: this.errors.map(String),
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
    errors: [],
  };
}

type World = { model: ModelState; trail: string[]; bounds: ModelBounds };

const TERMINAL = new Set(['processClosed', 'dispose']);
const FAMILIES = [
  'initialQueue',
  'sessionReady',
  'beginReplay',
  'endReplay',
  'prompt',
  'promptQueuePlacement',
  'cancel',
  'remove',
  'edit',
  'reorder',
  'resolvePermission',
  'promptResult',
  'idleAgentMessage',
  'quiesceTimer',
  'backgroundAgentStarts',
  'backgroundAgentFinishes',
  'permissionRequest',
  'childPermissionRequest',
  'childSessionEnds',
] as const;

/**
 * One model action: `family` names it, `pick` chooses among that family's transitions enabled in
 * the current state. Process exit and teardown are rarer, so that runs stay long.
 */
class Step implements fc.AsyncCommand<World, Real> {
  constructor(
    readonly family: string,
    readonly pick: number
  ) {}

  private enabled(world: World) {
    // A replayed background agent is settled by the replay's end in the real parser, which the
    // model does not track; it is left out.
    return successors(world.model, world.bounds).filter(
      (t) => t.label !== 'replayedBackgroundAgent' && t.label.split('(')[0] === this.family
    );
  }

  check(world: Readonly<World>): boolean {
    return this.enabled(world as World).length > 0;
  }

  async run(world: World, real: Real): Promise<void> {
    const options = this.enabled(world);
    const t = options[this.pick % options.length];
    // Independent of the machine: a prompt sent to an activated, idle session with an empty
    // queue starts a turn at once.
    const before = world.model;
    const idleBefore =
      before.activated &&
      !before.disposed &&
      before.m.phase.kind === 'ready' &&
      !before.m.agentTurnActive &&
      before.m.backgroundAgentCount === 0 &&
      before.m.queuedPrompts.length === 0;
    world.trail.push(t.label);
    world.model = t.next;
    await real.act(t.label);
    const trail = world.trail.join(' → ');
    expect(real.observe(world.model), trail).toEqual(expected(world.model));
    // Acceptance: a submitted prompt is acknowledged once, as queued exactly when it did not
    // start a turn at once.
    const submitted = /^prompt(?:QueuePlacement)?\((.*)\)$/.exec(t.label)?.[1];
    if (submitted && idleBefore) {
      expect(
        real.observe(world.model).providerPrompts,
        `${submitted} starts at once: ${trail}`
      ).toContain(submitted);
    }
    if (submitted) {
      expect(real.accepted.get(submitted), `acceptance of ${submitted}: ${trail}`).toBe(
        !world.model.started.includes(submitted)
      );
    }
    const violations = [...t.violations, ...checkState(world.model)].filter(
      (v) => HOLDING.has(v.invariant) && !(world.model.disposed && LIVE_ONLY.has(v.invariant))
    );
    // T5: a prompt the machine takes from the queue starts a turn; it is not re-queued.
    if (t.sendPromptRequeued.length > 0) {
      violations.push({ invariant: 'T5-sent-prompt-starts', detail: t.sendPromptRequeued.join() });
    }
    expect(violations, trail).toEqual([]);
  }

  toString(): string {
    return this.pick === 0 ? this.family : `${this.family}#${this.pick}`;
  }
}

const actions = fc.commands(
  [
    ...FAMILIES.map((family) => fc.nat({ max: 5 }).map((pick) => new Step(family, pick))),
    fc.constantFrom(...TERMINAL).map((family) => new Step(family, 0)),
  ],
  { maxCommands: 60, size: '+1' }
);

describe('SessionCell against the session-machine model', () => {
  it.each([
    ['background subagent calls', 'call'],
    ['running ACP child sessions', 'child'],
    ['nested ACP child sessions', 'nested'],
  ] as const)('conforms and keeps T1–T4, T7–T11 with %s', async (_name, mode) => {
    await fc.assert(
      fc.asyncProperty(actions, async (cmds) => {
        vi.useFakeTimers();
        const real = new Real(mode);
        const world: World = {
          model: initialModel(),
          trail: [],
          bounds: { ...BOUNDS, backgroundStartIsForeground: mode === 'call', teardown: true },
        };
        try {
          await fc.asyncModelRun(() => ({ model: world, real }), cmds);
          await vi.runAllTimersAsync();
          expect(real.errors.map(String), world.trail.join(' → ')).toEqual([]);
        } finally {
          if (!world.model.disposed) real.cell.dispose();
          vi.useRealTimers();
        }
      })
    );
  });
});
