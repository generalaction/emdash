import type { QueuedPrompt } from '@emdash/core/runtimes/acp/api/client';
import { createScope, type Scope } from '@emdash/shared/concurrency';
import { toast } from '@emdash/ui/react/primitives';
import { observe, remote } from '@emdash/wire/state';
import { conversationsContract } from '@core/features/conversations/api';
import { getConversationsClient } from '@core/features/conversations/api/browser/client';
import type {
  ConversationManagerStore,
  PendingAcpReturn,
} from '@core/features/conversations/api/browser/conversation-manager';
import {
  ACP_DRAFT_MAX_LENGTH,
  acpDraftMemento,
  type AcpDraftState,
} from '@core/features/conversations/contributions/mementos';
import { conversationSubject } from '@core/features/conversations/contributions/subject';
import { getMementoClient } from '@core/primitives/mementos/browser';
import { notifyReturnedPrompts } from './returned-prompts-handback';

// Only the digest survives idle time. An absent row differs from a saved empty draft.
function version(draft: AcpDraftState | null) {
  const bytes = new TextEncoder().encode(JSON.stringify(draft));
  if (!globalThis.crypto?.subtle) return Promise.resolve(undefined);
  return crypto.subtle.digest('SHA-256', bytes).then(
    (value) => new Uint8Array(value).join('.'),
    () => undefined
  );
}

// These IDs were still queued at disposal. Even equal paragraphs are distinct input.
function merge(
  base: AcpDraftState,
  returned: QueuedPrompt[],
  edit: PendingAcpReturn['edit']
): AcpDraftState {
  const texts: string[] = [];
  const attachments = [...base.attachments];
  const seen = new Set(attachments.map((a) => a.id));
  for (const prompt of returned) {
    const text =
      edit?.id === prompt.id && (edit.text.trim() || prompt.attachments?.length)
        ? edit.text
        : prompt.text;
    if (text.trim()) texts.push(text);
    for (const { id, mimeType, name } of prompt.attachments ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      attachments.push({ id, mimeType, name });
    }
  }
  const text = texts.length
    ? [base.text.trimEnd(), ...texts].filter(Boolean).join('\n\n')
    : base.text;
  if (text.length > ACP_DRAFT_MAX_LENGTH) throw new Error('Draft too long');
  return { version: '1', text, attachments };
}

export class ClosedQueue implements PendingAcpReturn {
  private prior: Promise<string | undefined>;
  private watchScope?: Scope;
  private disposed = false;
  private saveInFlight = false;
  private saveRequested = false;
  pending?: Promise<void>;
  seed?: AcpDraftState;
  restoredIds?: Set<string>;

  constructor(
    private readonly ids: Set<string>,
    private readonly generation: number,
    draft: AcpDraftState | null,
    public edit?: PendingAcpReturn['edit']
  ) {
    this.prior = version(draft);
  }

  suspend(manager: ConversationManagerStore, conversationId: string) {
    if (this.disposed || this.watchScope || this.saveInFlight) return;
    this.enqueue(manager, conversationId);
  }

  dispose(): void {
    this.disposed = true;
    this.saveRequested = false;
    this.stopWatching();
  }

  onNonSuspended(): void {
    this.saveRequested = false;
    this.stopWatching();
  }

  private stopWatching(): void {
    const scope = this.watchScope;
    this.watchScope = undefined;
    if (scope) void scope.dispose();
  }

  private enqueue(manager: ConversationManagerStore, conversationId: string): void {
    const entries = manager.pendingAcpReturns;
    const member = manager.conversations.get(conversationId);
    const owns = () =>
      !this.disposed &&
      entries.get(conversationId) === this &&
      manager.localAcpGeneration === this.generation &&
      !!member &&
      manager.conversations.get(conversationId) === member;
    if (!owns()) return;
    if (this.saveInFlight) {
      this.saveRequested = true;
      return;
    }
    this.saveInFlight = true;
    const previous = this.pending ?? Promise.resolve();
    this.pending = previous
      .catch(() => {})
      .then(async () => {
        if (!owns() || !this.ids.size) return;
        const outcome = await this.save(conversationId, owns);
        if (outcome === 'watch') await this.watch(manager, conversationId, owns);
        else if (outcome === 'done' || outcome === 'gone') this.finish(manager, conversationId);
        else if (outcome === 'defer') this.finish(manager, conversationId, true);
      })
      .catch(() => {
        if (!owns()) return;
        toast.error('Failed to update queued messages');
        this.finish(manager, conversationId, true);
      })
      .finally(() => {
        this.saveInFlight = false;
        if (this.saveRequested && !this.disposed && this.ids.size && owns()) {
          this.saveRequested = false;
          this.enqueue(manager, conversationId);
        }
      });
  }

  private finish(
    manager: ConversationManagerStore,
    conversationId: string,
    retainEdit = false
  ): void {
    this.dispose();
    const entries = manager.pendingAcpReturns;
    if (entries.get(conversationId) !== this) return;
    // Reopen needs the edit when we defer a batch or a removal fails.
    if (retainEdit && this.edit) entries.set(conversationId, { edit: this.edit });
    else entries.delete(conversationId);
  }

  private async watch(
    manager: ConversationManagerStore,
    conversationId: string,
    owns: () => boolean
  ): Promise<void> {
    if (this.disposed || this.watchScope || !this.ids.size || !owns()) return;
    const scope = createScope({ label: `closed-queue:${conversationId}` });
    this.watchScope = scope;
    try {
      const client = await getConversationsClient();
      if (scope.disposed || !owns()) return;
      const sessions = remote(conversationsContract.acp.session, client.acp.session, { scope });
      const session = sessions({ conversationId });
      observe(
        session.states.state,
        (snapshot) => {
          if (scope.disposed || !owns()) return;
          const state = snapshot.value;
          if (!state) return;
          if (!state.suspended) {
            this.finish(manager, conversationId);
            return;
          }
          if (!state.returnedPrompts?.some((prompt) => this.ids.has(prompt.id))) return;
          this.enqueue(manager, conversationId);
        },
        { scope }
      );
    } catch {
      if (owns()) this.finish(manager, conversationId, true);
      else this.dispose();
    }
  }

  private async save(
    conversationId: string,
    owns: () => boolean
  ): Promise<'watch' | 'done' | 'gone' | 'defer'> {
    const client = await getConversationsClient();
    if (!owns()) return 'gone';
    const { data } = await client.acp.session.state({ conversationId }, 'state').snapshot();
    if (!owns()) return 'gone';
    if (!data.suspended) return 'gone';
    const batch = data.suspended ? data.returnedPrompts : undefined;
    const returned = batch?.filter((p) => this.ids.has(p.id));
    if (this.edit && !this.ids.has(this.edit.id)) this.edit = undefined;
    // Never save past an unknown ID. Reopen would append that earlier prompt last.
    if (!returned?.length) return 'watch';
    if (returned.some((prompt, i) => batch?.[i] !== prompt)) return 'defer';

    const mementos = getMementoClient();
    const subject = conversationSubject({ conversationId });
    const row = mementos.wire.memento.state({ ...subject, mementoId: acpDraftMemento.id }, 'value');
    const draft = mementos.createPersistentHandle(subject, acpDraftMemento);
    let next: AcpDraftState;
    try {
      await draft.ready;
      if (!owns()) return 'gone';
      const base = draft.value;
      const stored = draft.hasStoredValue ? base : null;
      const prior = await this.prior;
      if (!prior || prior !== (await version(stored))) throw new Error('Draft changed');
      if (!owns()) return 'gone';
      const current = (await row.snapshot()).data;
      if (!owns()) return 'gone';
      if (
        draft.hasStoredValue !== !!stored ||
        draft.value !== base ||
        (current?.data ?? null) !== (stored ? JSON.stringify(stored) : null)
      )
        throw new Error('Draft changed');
      next = merge(base, returned, this.edit);
      this.seed = base;
      draft.update(next);
    } finally {
      // dispose flushes exactly once and unregisters even on a failed write.
      await draft.dispose();
    }
    const expected = JSON.stringify(next);
    for (const prompt of returned) {
      if (!owns()) return 'gone';
      const confirmed = (await row.snapshot()).data;
      if (!owns()) return 'gone';
      if (confirmed?.data !== expected) throw new Error('Incomplete draft');
      if (!this.restoredIds?.size) {
        this.seed = next;
        this.restoredIds = new Set(returned.map((p) => p.id));
        notifyReturnedPrompts(toast.info, conversationId, returned.length);
      }
      const result = await client.acp.deleteQueuedPrompt({ conversationId, id: prompt.id });
      if (!result.success) throw result.error;
      this.restoredIds.delete(prompt.id);
      if (this.edit?.id === prompt.id) this.edit = undefined;
    }
    for (const prompt of returned) this.ids.delete(prompt.id);
    this.prior = version(next);
    return this.ids.size ? 'watch' : 'done';
  }
}
