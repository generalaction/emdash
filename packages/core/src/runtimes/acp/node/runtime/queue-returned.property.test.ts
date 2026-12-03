/**
 * Property (issue #3614): a queued message is, after every step, in exactly one place: the
 * runtime's queue, the saved list of returned prompts, the composer draft, or taken by the agent
 * once. It is never re-sent automatically, duplicated or dropped, over generated sequences of:
 * queue a message, the agent answers, the agent is killed, the agent shuts itself down (and is
 * handed a prompt it never takes), renderer reload (also in the middle of putting returned
 * prompts back), app quit and relaunch, reopen the chat, edit the draft, and send the draft.
 *
 * The runtime and its intent store are real. The client follows the renderer's protocol
 * (`AcpChatStore._receiveReturnedPrompts`): merge with `mergeReturnedPrompts`, save the draft,
 * then `takeReturnedPrompts`. Its draft is saved when merged and when sent; typed edits are
 * lost on reload unless saved, as with the debounced composer save.
 */
import { deferred } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  mergeReturnedPrompts,
  type DraftWithReturnedPrompts,
  type QueuedPrompt,
} from '#runtimes/acp/api';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CONVERSATION = 'conv-property';
// Weighted so that most runs queue several messages, stop the agent and reopen the chat.
// agentDies: the process is killed. agentShutsDown: it ends its turn, is handed the next queued
// prompt and exits without taking it.
const OPS = {
  queue: 6,
  answer: 2,
  agentDies: 2,
  agentShutsDown: 2,
  reload: 1,
  reloadMidHandoff: 1,
  quitRelaunch: 1,
  reopen: 3,
  editDraft: 1,
  send: 2,
} as const;
type Op = keyof typeof OPS;
const opArbitrary = fc.oneof(
  ...Object.entries(OPS).map(([op, weight]) => ({ arbitrary: fc.constant(op as Op), weight }))
);
type PromptResponse = { stopReason: 'end_turn' | 'cancelled' };

const emptyDraft = (): DraftWithReturnedPrompts => ({
  text: '',
  attachments: [],
  returnedPromptIds: [],
});

type PromptRequestLike = { sessionId: string; prompt: Array<{ type: string; text?: string }> };
const textOf = (request: PromptRequestLike) =>
  request.prompt.map((block) => block.text ?? '').join('');

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

class World {
  readonly h = makeAcpHarness({ lifecycle: { activationDrainTimeoutMs: 1000 } });
  readonly input = makeStartInput({ conversationId: CONVERSATION, sessionId: 'session-1' });
  rt = new AcpRuntime(this.h.deps);
  pending: Array<ReturnType<typeof deferred<PromptResponse>>> = [];
  saved = emptyDraft(); // the persisted draft
  draft: DraftWithReturnedPrompts | null = null; // the open composer, null when not loaded
  attached = true;
  shuttingDown = false;
  readonly tokens: string[] = [];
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

  private async savedReturned(): Promise<readonly QueuedPrompt[]> {
    const live = this.state();
    if (live) return live.returnedPrompts ?? [];
    const listed = await this.h.deps.intents.list();
    const payload = listed.success ? listed.data[0]?.payload : undefined;
    return (payload as { returnedPrompts?: QueuedPrompt[] } | undefined)?.returnedPrompts ?? [];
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
    const { added: _added, ...merged } = mergeReturnedPrompts(this.draft!, returned);
    this.draft = merged;
    this.saved = { ...merged };
    if (!takeAfterSaving) return;
    const runtime = this.rt as AcpRuntime & {
      takeReturnedPrompts?: AcpRuntime['takeReturnedPrompts'];
    };
    runtime.takeReturnedPrompts?.(
      CONVERSATION,
      returned.map((prompt) => prompt.id)
    );
  }

  async step(op: Op): Promise<void> {
    switch (op) {
      case 'queue': {
        if (!this.attached) break;
        const token = `<q${this.n++}>`;
        const sent = await this.rt.sendPrompt(CONVERSATION, { text: token });
        if (sent.success) this.tokens.push(token);
        break;
      }
      case 'answer':
        this.pending.shift()?.resolve({ stopReason: 'end_turn' });
        break;
      case 'agentDies':
      case 'agentShutsDown': {
        if (this.state()?.suspended || !this.attached) break;
        if (op === 'agentShutsDown') {
          // It ends its turn first, so the next queued prompt is handed to it as it exits.
          this.shuttingDown = true;
          this.pending.shift()?.resolve({ stopReason: 'end_turn' });
          await settle();
        }
        this.h.agent.closeConnection();
        for (const turn of this.pending.splice(0)) turn.reject(new Error('ACP connection closed'));
        this.h.lastChild.emitExit(1);
        await settle();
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
      case 'quitRelaunch':
        await this.rt.dispose();
        this.pending = [];
        this.rt = new AcpRuntime(this.h.deps);
        await this.rt.reconcile();
        this.attached = false;
        this.draft = null;
        break;
      case 'reopen':
        await this.putBack(true);
        break;
      case 'editDraft':
        if (this.draft) this.draft = { ...this.draft, text: `${this.draft.text} typed` };
        break;
      case 'send': {
        if (!this.draft || this.draft.text.trim() === '' || !this.attached) break;
        const text = this.draft.text;
        this.draft = { ...this.draft, text: '', attachments: [] };
        this.saved = { ...this.draft };
        const sent = await this.rt.sendPrompt(CONVERSATION, { text });
        if (!sent.success) {
          // The renderer puts a rejected message back in the composer.
          this.draft = { ...this.draft, text };
          this.saved = { ...this.draft };
        }
        break;
      }
    }
    await settle();
  }

  /** Where each queued message is; each must be in exactly one place. */
  async places(): Promise<Record<string, number>> {
    const draft = this.draft ?? this.saved;
    const held = new Set(draft.returnedPromptIds);
    const queue = this.state()?.queuedPrompts ?? [];
    const returned = (await this.savedReturned()).filter((prompt) => !held.has(prompt.id));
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
          count([draft.text], token) +
          count(delivered, token),
      ])
    );
  }
}

describe('queued messages are never lost, duplicated or re-sent', () => {
  it('each queued message is in exactly one place after every step', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArbitrary, { minLength: 1, maxLength: 30 }), async (ops) => {
        const world = new World();
        await world.start();
        try {
          for (const [index, op] of ops.entries()) {
            await world.step(op);
            const places = await world.places();
            for (const [token, count] of Object.entries(places)) {
              expect(count, `${token} after ${ops.slice(0, index + 1).join(' → ')}`).toBe(1);
            }
          }
        } finally {
          await world.rt.dispose();
        }
      })
    );
  }, 120_000);
});
