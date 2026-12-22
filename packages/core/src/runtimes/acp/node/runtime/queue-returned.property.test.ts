/**
 * Property (issue #3614, minimal variant): returned prompts live in the runtime's memory until
 * the composer has them. Over generated sequences of queue, answer, agent killed, agent shuts
 * itself down (also with the exit seen before the pipe closes), reload, reload in the middle of
 * a hand-back, quit and relaunch, reopen, edit and clear the draft, and send:
 * - no queued message is ever in two places (no duplicate, no re-send);
 * - none is lost, except live queued prompts dropped at a quit and relaunch before the agent
 *   receives them (`lostAtQuit` records those); returned prompts are persisted across the quit;
 * - the composer shows returned messages in queue order.
 * The client follows the renderer: `appendReturnedPrompts`, save the draft, `deleteQueuedPrompt`.
 */
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { appendReturnedPrompts } from '#runtimes/acp/api';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import { AcpRuntime } from './runtime';

const CONVERSATION = 'conv-property';
// Weighted so that most runs queue several messages, stop the agent and reopen the chat.
// agentDies: the process is killed. agentShutsDown: it ends its turn, is handed the next queued
// prompt and exits without taking it; in the ExitFirst variant the exit is seen well before the
// pipe closes. An open composer reacts to returned prompts after every step and, during a
// shutdown, between its parts, as the renderer's reaction does.
const OPS = {
  queue: 6,
  answer: 2,
  agentDies: 2,
  sessionGone: 2,
  agentShutsDown: 2,
  agentShutsDownExitFirst: 2,
  reload: 1,
  reloadMidHandoff: 1,
  quitRelaunch: 1,
  reopen: 3,
  editDraft: 1,
  clearDraft: 1,
  send: 2,
} as const;
type Op = keyof typeof OPS;
const opArbitrary = fc.oneof(
  ...Object.entries(OPS).map(([op, weight]) => ({ arbitrary: fc.constant(op as Op), weight }))
);
type PromptResponse = { stopReason: 'end_turn' | 'cancelled' };

type Draft = { text: string };
const emptyDraft = (): Draft => ({ text: '' });

type PromptRequestLike = { sessionId: string; prompt: Array<{ type: string; text?: string }> };
const textOf = (request: PromptRequestLike) =>
  request.prompt.map((block) => block.text ?? '').join('');

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

class World {
  readonly intents = createMemorySessionIntentStore();
  readonly h = makeAcpHarness({
    intents: this.intents,
    lifecycle: { activationDrainTimeoutMs: 1000 },
  });
  readonly input = makeStartInput({ conversationId: CONVERSATION, sessionId: 'session-1' });
  rt = new AcpRuntime(this.h.deps);
  pending: Array<ReturnType<typeof deferred<PromptResponse>>> = [];
  saved = emptyDraft(); // the persisted draft
  draft: Draft | null = null; // the open composer, null when not loaded
  attached = true;
  shuttingDown = false;
  readonly tokens: string[] = [];
  /** For each token, when the message holding it was last submitted (queue position). */
  private readonly submittedAt = new Map<string, number>();
  private submissions = 0;
  readonly taken: string[] = []; // prompts the agent took (it reacts to each)
  private n = 0;

  constructor() {
    this.h.agent.prompt.mockImplementation(async (request: PromptRequestLike) => {
      const turn = deferred<PromptResponse>();
      this.pending.push(turn);
      if (this.shuttingDown) return turn.promise; // handed, but the agent exits without it
      this.taken.push(textOf(request));
      await this.h.client().sessionUpdate({
        sessionId: request.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
      });
      return turn.promise;
    });
    // An agent honours session/cancel by ending the prompt it is running.
    this.h.agent.cancel.mockImplementation(async () => {
      for (const turn of this.pending.splice(0)) turn.resolve({ stopReason: 'cancelled' });
    });
  }

  async start(): Promise<void> {
    await this.rt.startSession(this.input, 'resume');
    void this.rt.sendPrompt(CONVERSATION, { text: 'busy' }); // keeps the agent working
    await settle();
    this.draft = { ...this.saved };
  }

  private state() {
    const models = this.rt.sessionLiveModels(CONVERSATION);
    return models ? peek(models.states.state) : undefined;
  }

  /** Live queued prompts the agent had not received when the runtime quit. */
  readonly lostAtQuit = new Set<string>();
  /** Deleted from the draft by the user: 0 places, or 1 if a hand-back brings it back. */
  readonly cleared = new Set<string>();

  private persistedHeldTexts(): string[] {
    return this.intents.snapshot().flatMap((intent) => {
      const payload = intent.payload as { heldPrompts?: { text: string }[] };
      return payload.heldPrompts?.map((prompt) => prompt.text) ?? [];
    });
  }

  private async open(): Promise<void> {
    if (!this.attached) {
      await this.rt.attachSession(this.input);
      this.attached = true;
    }
    this.draft ??= { ...this.saved };
  }

  private async putBack(takeAfterSaving: boolean): Promise<void> {
    await this.open();
    const returned = this.state()?.returnedPrompts ?? [];
    if (returned.length === 0) return;
    this.draft = {
      text: appendReturnedPrompts({ text: this.draft!.text, attachmentIds: [] }, returned).text,
    };
    this.saved = { ...this.draft };
    if (!takeAfterSaving) return;
    for (const prompt of returned) this.rt.deleteQueuedPrompt(CONVERSATION, prompt.id);
  }

  /** The renderer's reaction: an open composer takes returned prompts as they appear. */
  private async react(): Promise<void> {
    await settle();
    if (this.draft && this.attached) await this.putBack(true);
  }

  /** Queue positions of the messages the composer shows, in the order it shows them. */
  draftOrder(): number[] {
    const text = (this.draft ?? this.saved).text;
    return [...text.matchAll(/<q\d+>/g)].map(([token]) => this.submittedAt.get(token) ?? -1);
  }

  async step(op: Op): Promise<void> {
    switch (op) {
      case 'queue': {
        if (!this.attached) break;
        const token = `<q${this.n++}>`;
        const sent = await this.rt.sendPrompt(CONVERSATION, { text: token });
        if (sent.success) {
          this.tokens.push(token);
          this.submittedAt.set(token, this.submissions++);
        }
        break;
      }
      case 'answer':
        this.pending.shift()?.resolve({ stopReason: 'end_turn' });
        break;
      case 'agentDies':
      case 'sessionGone':
      case 'agentShutsDown':
      case 'agentShutsDownExitFirst': {
        if (this.state()?.suspended || !this.attached) break;
        const close = () => {
          this.h.agent.closeConnection();
          for (const turn of this.pending.splice(0)) {
            turn.reject(new Error('ACP connection closed'));
          }
        };
        if (op !== 'agentDies') {
          // It ends its turn first, so the next queued prompt is handed to it as it exits.
          this.shuttingDown = true;
          this.pending.shift()?.resolve({ stopReason: 'end_turn' });
          await this.react();
        }
        if (op === 'sessionGone') {
          for (const turn of this.pending.splice(0)) {
            turn.reject({ code: -32002, data: { sessionId: 'session-1' } });
          }
        } else if (op === 'agentShutsDownExitFirst') {
          this.h.lastChild.emitExit(1);
          await this.react();
          close();
        } else {
          close();
          await this.react();
          this.h.lastChild.emitExit(1);
        }
        await this.react();
        this.shuttingDown = false;
        break;
      }
      case 'reload':
        this.draft = null;
        break;
      case 'reloadMidHandoff':
        await this.putBack(false);
        this.draft = null;
        break;
      case 'quitRelaunch': {
        // Live queued prompts (not yet handed to the agent) go with the runtime; returned
        // prompts are persisted and come back when the conversation is reopened.
        const before = await this.places();
        const draft = this.saved.text;
        const held = new Set([
          ...(this.state()?.returnedPrompts ?? []).flatMap(
            (prompt) => prompt.text.match(/<q\d+>/g) ?? []
          ),
          ...this.persistedHeldTexts().flatMap((text) => text.match(/<q\d+>/g) ?? []),
        ]);
        await this.rt.dispose();
        const after = new Set(this.taken.join(' ').match(/<q\d+>/g) ?? []);
        for (const [token, count] of Object.entries(before)) {
          if (count === 1 && !draft.includes(token) && !after.has(token) && !held.has(token))
            this.lostAtQuit.add(token);
        }
        this.pending = [];
        this.rt = new AcpRuntime(this.h.deps);
        await this.rt.reconcile();
        this.attached = false;
        this.draft = null;
        break;
      }
      case 'clearDraft':
        if (!this.draft) break;
        for (const [token] of this.draft.text.matchAll(/<q\d+>/g)) this.cleared.add(token);
        this.saved = this.draft = { text: '' };
        break;
      case 'reopen':
        await this.putBack(true);
        break;
      case 'editDraft':
        // Typing a new paragraph; rewording a returned one is the stated duplicate case.
        if (this.draft) this.draft = { ...this.draft, text: `${this.draft.text}\n\ntyped` };
        break;
      case 'send': {
        if (!this.draft || this.draft.text.trim() === '' || !this.attached) break;
        const text = this.draft.text;
        this.draft = { text: '' };
        this.saved = { ...this.draft };
        const sent = await this.rt.sendPrompt(CONVERSATION, { text });
        if (sent.success) {
          const at = this.submissions++;
          for (const [token] of text.matchAll(/<q\d+>/g)) this.submittedAt.set(token, at);
        } else {
          // The renderer puts a rejected message back in the composer.
          this.draft = { ...this.draft, text };
          this.saved = { ...this.draft };
        }
        break;
      }
    }
    await this.react();
  }

  /** Where each queued message is; each must be in exactly one place. */
  async places(): Promise<Record<string, number>> {
    const draft = this.draft ?? this.saved;
    const queue = this.state()?.queuedPrompts ?? [];
    // One the draft already shows is only waiting to be removed: the next hand-back skips it.
    const returned = appendReturnedPrompts(
      { text: draft.text, attachmentIds: [] },
      this.state()?.returnedPrompts ?? []
    ).added;
    // While no composer is attached, a persisted held prompt still waits in the intent.
    const persisted = this.attached ? [] : this.persistedHeldTexts();
    const delivered = this.taken;
    const count = (texts: readonly string[], token: string) =>
      texts.reduce((total, text) => total + text.split(token).length - 1, 0);
    return Object.fromEntries(
      this.tokens.map((token) => [
        token,
        count(
          queue.map((prompt) => prompt.text),
          token
        ) +
          count(
            returned.map((prompt) => prompt.text),
            token
          ) +
          Math.max(0, count(persisted, token) - count([draft.text], token)) +
          count([draft.text], token) +
          count(delivered, token),
      ])
    );
  }
}

describe('queued messages are never lost, duplicated or re-sent', () => {
  it('no message is ever duplicated, and only live queued messages can be lost at quit', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArbitrary, { minLength: 1, maxLength: 30 }), async (ops) => {
        const world = new World();
        await world.start();
        try {
          for (const [index, op] of ops.entries()) {
            await world.step(op);
            const places = await world.places();
            const trail = ops.slice(0, index + 1).join(' → ');
            for (const [token, count] of Object.entries(places)) {
              const cleared = world.cleared.has(token);
              const expected = world.lostAtQuit.has(token) ? [0] : cleared ? [0, 1] : [1];
              expect(expected, `${token} (${count}) after ${trail}`).toContain(count);
            }
            const order = world.draftOrder();
            expect(order, `draft order after ${trail}`).toEqual([...order].sort((a, b) => a - b));
          }
        } finally {
          await world.rt.dispose();
        }
      })
    );
  }, 120_000);
});
