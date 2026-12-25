import { formatHostRef } from '@emdash/core/primitives/host/api';
import type { AttachmentRef } from '@emdash/core/services/attachments/api';
import { ChatComposer, ImageViewerDialog, MermaidViewerDialog } from '@emdash/ui/react/components';
import type {
  CommandItem,
  ComposerAttachment,
  ComposerPermissionRequest,
  ContextMentionProvider,
  MentionItem,
  PromptEditorRef,
} from '@emdash/ui/react/components';
import { Button, toast } from '@emdash/ui/react/primitives';
import { ArrowDown, MessageSquare } from 'lucide-react';
import { observer, useObserver } from 'mobx-react-lite';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hostRefFromConnectionId } from '@core/features/agents/api/browser/client';
import { useAgentMetadata } from '@core/features/agents/api/browser/use-agent-metadata';
import { useAgents } from '@core/features/agents/api/browser/use-agents';
import { AgentIcon } from '@core/features/agents/contributions/browser/agent-icon';
import { ChatTranscript } from '@core/features/conversations/api/browser/chat/chat-transcript';
import type {
  ChatCommands,
  ChatView,
} from '@core/features/conversations/api/browser/chat/chat-transcript';
import {
  diffCommentsMention,
  hasDiffCommentsMention,
} from '@core/features/conversations/api/browser/chat/diff-comments-mention';
import { useProviderSettings } from '@core/features/conversations/api/browser/provider-preferences';
import { conversationRegistry } from '@core/features/conversations/api/browser/stores/conversation-registry';
import { selectCachedProviderOptions } from '@core/features/conversations/contributions/browser/provider-composer-options';
import { useConnectedIssueProviders } from '@core/features/integrations/api/browser/use-connected-issue-providers';
import { IntegrationIcon } from '@core/features/integrations/contributions/browser/integration-icon';
import { getIssuesClient } from '@core/features/issues/api/browser/client';
import { usePromptLibrary } from '@core/features/library/api/browser/prompts/use-prompt-library';
import {
  getProjectSshConnectionId,
  getProjectStore,
  getProjectViewStore,
  projectData,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { getSearchClient } from '@core/features/search/api/client';
import { getGitRepositoryStore } from '@core/features/source-control/api/browser/stores/source-control-selectors';
import { draftCommentsStoreToken } from '@core/features/source-control/contributions/browser/task-stores';
// TODO(conversations-extraction): Pass task state into ACP chat instead of importing task stores.
import {
  asProvisioned,
  getRegisteredTaskData,
  getTaskStore,
} from '@core/features/tasks/api/browser/task-state/task-selectors';
import { openModal } from '@core/manifests/browser/modal-api';
import { projectAvailabilityUi } from '@core/manifests/browser/project-availability-ui';
import { openExternal } from '@core/primitives/desktop-host/browser/host-client';
import { issueMentionToken, parseIssueMentionToken } from '@core/primitives/issues/api';
import { resolveIssueMentionSource } from '@core/primitives/issues/api/issue-context';
import { linkedIssueMentionName, type LinkedIssue } from '@core/primitives/linked-issues/api';
import { log } from '@core/primitives/logging/browser/logger';
import { usePaneContext } from '@core/primitives/workbench-shell/browser/tabs/pane-context';
import type { AcpChatStore, AcpPromptAttachment } from './acp-chat-store';
import type { AcpChatTab } from './acp-chat-tab-provider';
import { chatViewCommandForShortcut, executeChatViewCommand } from './acp-chat-view-commands';
import {
  shouldUseAcpImageAttachment,
  toAcpImageAttachmentMimeType,
  uploadDroppedFile,
} from './acp-dropped-file';
import { AcpModelPicker } from './acp-model-picker';
import { openSubagentTab } from './acp-subagent-tabs';
import { useAgentIconSrc } from './agent-icon-src';
import { appendDraftCommentsContext } from './draft-comments-context';
import { buildIssueMentionHiddenContext } from './issue-mention-context';
import { createTranscriptFileCommands } from './transcript-file-commands';

// ── Helpers ───────────────────────────────────────────────────────────────────

const attachmentDataUrlCache = new Map<string, string>();
const ISSUE_SEARCH_MIN_LENGTH = 2;
const ISSUE_SEARCH_LIMIT = 20;
const SLASH_COMMANDS_SECTION = 'Commands';
const SLASH_PROMPTS_SECTION = 'Prompts';

function promptPreview(text: string): string {
  return text.split(/\r?\n/, 1)[0] ?? '';
}

function commandMatchesQuery(command: CommandItem, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return [command.name, command.label, command.description]
    .filter((value): value is string => !!value)
    .some((value) => value.toLowerCase().includes(normalized));
}

function toIssueMentionItem(issue: LinkedIssue): MentionItem {
  const token = issueMentionToken(issue.provider, issue.identifier, issue);
  return {
    id: token,
    label: token,
    name: linkedIssueMentionName(issue),
    kind: 'issue',
    description: issue.title,
    icon: <IntegrationIcon provider={issue.provider} size={13} />,
  };
}

function issueMatchesQuery(issue: LinkedIssue, query: string): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return true;
  return [issue.identifier, issue.displayIdentifier, issue.title]
    .filter((value): value is string => !!value)
    .some((value) => value.toLowerCase().includes(normalized));
}

/** Map an AcpPermissionRequest to the ComposerPermissionRequest shape the UI expects. */
function toComposerPermission(
  req: AcpChatStore['permissionQueue'][number] | undefined
): ComposerPermissionRequest | null {
  if (!req) return null;
  return {
    requestId: req.requestId,
    title: req.title,
    options: req.options.map((o) => ({
      optionId: o.optionId,
      name: o.name,
      kind: o.kind,
    })),
  };
}

function readFileAsDataUrl(file: File): Promise<string | undefined> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}

async function uploadImageFile(
  store: AcpChatStore,
  file: File
): Promise<AcpPromptAttachment | null> {
  const mimeType = toAcpImageAttachmentMimeType(file);
  if (!mimeType) {
    log.warn('Dropped image type is not supported for ACP attachments', {
      name: file.name,
      type: file.type,
    });
    return null;
  }

  const previewUrl = await readFileAsDataUrl(file);
  let ref: AttachmentRef | null;
  try {
    ref = await uploadDroppedFile(store, file, mimeType);
  } catch (error) {
    log.warn('Failed to prepare ACP attachment upload', { name: file.name, error });
    return null;
  }

  if (!ref) return null;
  return {
    ref: { type: 'attachment', id: ref.id, name: ref.name, mimeType },
    previewUrl,
  };
}

function toComposerAttachment(attachment: AcpPromptAttachment): ComposerAttachment {
  return {
    id: attachment.ref.id,
    name: attachment.ref.name ?? 'image',
    kind: 'image',
    previewUrl: attachment.previewUrl,
    mimeType: attachment.ref.mimeType,
  };
}

async function resolveAttachmentDataUrl(store: AcpChatStore, id: string): Promise<string | null> {
  const cacheKey = `${store.conversationId}:${id}`;
  const cached = attachmentDataUrlCache.get(cacheKey);
  if (cached) return cached;
  try {
    const result = await store.downloadAttachment(id);
    if (!result.success) return null;
    const dataUrl = `data:${result.data.ref.mimeType};base64,${bytesToBase64(result.data.data)}`;
    attachmentDataUrlCache.set(cacheKey, dataUrl);
    return dataUrl;
  } catch (error) {
    log.warn('Failed to resolve ACP attachment', { id, error });
    return null;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

const DraftSaveWarning = observer(function DraftSaveWarning({ store }: { store: AcpChatStore }) {
  return (
    <div role="status">
      {!store.queuedPromptEdit && store.draftExceedsSaveLimit && (
        <div className="mb-2 rounded-md border border-border-warning bg-background-warning px-3 py-2 text-xs text-foreground">
          This draft is too long to save in full. Copy the text before closing this chat or
          quitting.
        </div>
      )}
    </div>
  );
});

// ── Composer for a single store ────────────────────────────────────────────────
//
// Keyed by conversationId to isolate view-local UI. The store owns the editor
// model so the document, selection, viewport and undo history survive remounts.

const ComposerForStore = observer(function ComposerForStore({
  store,
  composerSlot,
  providerName,
  onViewerOpen,
}: {
  store: AcpChatStore;
  composerSlot: HTMLElement;
  providerName?: string;
  onViewerOpen: (src?: string, alt?: string) => void;
}) {
  const editorApiRef = useRef<PromptEditorRef | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachments = store.draftAttachments.map(toComposerAttachment);
  const { value: promptLibrary } = usePromptLibrary();
  const disabledReason = projectAvailabilityUi.getLiveActionDisabledReason(store.projectId);
  const draftComments = getTaskStore(store.projectId, store.taskId)?.get(draftCommentsStoreToken);

  // Autofocus when the slot becomes available.
  useEffect(() => {
    if (!store.queuedPromptEdit) editorApiRef.current?.focus();
  }, [composerSlot, store]);

  const buildHiddenIssueContext = useCallback(
    (value: string) =>
      buildIssueMentionHiddenContext(value, async (target) => {
        const source = resolveIssueMentionSource(
          target,
          getRegisteredTaskData(store.projectId, store.taskId)?.linkedIssue
        );
        if (!source) return null;
        const result = await (
          await getIssuesClient()
        ).getIssueContext({
          provider: target.provider,
          options: {
            identifier: source.identifier,
            accountId: source.accountId,
            issueUrl: source.issueUrl,
            projectId: store.projectId,
          },
        });
        if (!result.success) {
          log.warn('Failed to resolve issue mention context', {
            token: target.token,
            error: result.error,
          });
          return null;
        }
        return result.data;
      }),
    [store.projectId, store.taskId]
  );

  const handleSubmit = useCallback(
    (value: string) => {
      const promptAttachments = store.draftAttachments;
      if (!value.trim() && promptAttachments.length === 0) return;
      const comments = hasDiffCommentsMention(value) ? (draftComments?.comments ?? []) : [];
      const hiddenContext = appendDraftCommentsContext(buildHiddenIssueContext(value), comments);
      // Only consume the comments that were sent; ones added or edited mid-flight stay drafted.
      store.submitPrompt(value, promptAttachments, hiddenContext, () =>
        draftComments?.deleteSent(comments)
      );
    },
    [store, buildHiddenIssueContext, draftComments]
  );

  const handleStop = useCallback(() => {
    store.stop();
  }, [store]);

  const handleResolvePermission = useCallback(
    (optionId: string | null) => {
      if (!optionId) return;
      store.resolvePermission(optionId);
    },
    [store]
  );

  const handleAttach = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  // The composer reports a dropped image twice in one event: as an image, then with all files.
  const mentionedFilesRef = useRef(new WeakSet<File>());

  /** Attaches everything that is not a supported image; returns the files it attached. */
  const addFileMentions = useCallback(
    async (files: File[]): Promise<File[]> => {
      const regularFiles = files.filter((file) => !shouldUseAcpImageAttachment(file));
      for (const file of regularFiles) mentionedFilesRef.current.add(file);
      const attached: File[] = [];
      const refs = await Promise.all(
        regularFiles.map(async (file) => {
          try {
            return await uploadDroppedFile(store, file);
          } catch (error) {
            log.warn('Failed to upload dropped ACP file', { name: file.name, error });
            return null;
          }
        })
      );

      for (const [index, ref] of refs.entries()) {
        if (!ref) continue;
        if (!ref.targetPath) {
          void store.deleteAttachment(ref.id);
          toast.error('Failed to attach file', {
            description: `${regularFiles[index]?.name ?? ref.name} has no target Host path.`,
          });
          continue;
        }
        const targetPath = ref.targetPath.replace(/\\/g, '/');
        editorApiRef.current?.insertMention({
          id: targetPath,
          label: targetPath,
          name: ref.name,
          kind: 'file',
        });
        attached.push(regularFiles[index]!);
      }
      return attached;
    },
    [store]
  );

  const addImageFiles = useCallback(
    async (files: File[]) => {
      const supportedFiles = files.filter((file) => toAcpImageAttachmentMimeType(file) !== null);
      // Let the rest of a drop event run, so images it attaches as files are known by now.
      await Promise.resolve();
      const unsupportedFiles = files.filter(
        (file) =>
          toAcpImageAttachmentMimeType(file) === null && !mentionedFilesRef.current.has(file)
      );
      if (unsupportedFiles.length > 0) {
        const unsupportedNames = unsupportedFiles
          .map((file) => file.name || 'unnamed image')
          .join(', ');
        toast.error('Unsupported image format', {
          description: `${unsupportedNames} could not be attached. Use PNG, JPEG, GIF, or WebP.`,
        });
      }

      const next = await Promise.all(supportedFiles.map((file) => uploadImageFile(store, file)));
      const uploaded = next.filter((att): att is AcpPromptAttachment => att !== null);
      if (uploaded.length > 0) {
        store.addDraftAttachments(uploaded);
      }
    },
    [store]
  );

  const handleFilesDropped = useCallback(
    async (files: File[]) => {
      const imagesMissingBrowserMime = files.filter(
        (file) => !file.type.toLowerCase().startsWith('image/') && shouldUseAcpImageAttachment(file)
      );
      const [, attached] = await Promise.all([
        addImageFiles(imagesMissingBrowserMime),
        addFileMentions(files),
      ]);
      const images = attached.filter((file) => file.type.toLowerCase().startsWith('image/'));
      if (images.length > 0) {
        const single = images.length === 1;
        toast.info(single ? 'Image attached as a file' : 'Images attached as files', {
          description: `${images.map((file) => file.name).join(', ')} ${
            single
              ? 'is not a PNG, JPEG, GIF, or WebP image'
              : 'are not PNG, JPEG, GIF, or WebP images'
          }.`,
        });
      }
    },
    [addFileMentions, addImageFiles]
  );

  const handleAttachmentsChange = useCallback(
    (next: ComposerAttachment[]) => {
      const nextIds = new Set(next.map((attachment) => attachment.id));
      for (const attachment of attachments) {
        if (attachment.kind === 'image' && !nextIds.has(attachment.id)) {
          store.removeDraftAttachment(attachment.id);
        }
      }
    },
    [attachments, store]
  );

  const handleFileInputChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (files.length === 0) return;

      const images = files.filter(shouldUseAcpImageAttachment);
      await Promise.all([addImageFiles(images), addFileMentions(files)]);
    },
    [addFileMentions, addImageFiles]
  );

  const workspaceId = useObserver(
    () => asProvisioned(getTaskStore(store.projectId, store.taskId))?.workspaceId
  );
  const linkedIssue = useObserver(
    () => getRegisteredTaskData(store.projectId, store.taskId)?.linkedIssue
  );
  const issueProviderContext = useObserver(() => {
    const project = projectData(getProjectStore(store.projectId));
    return {
      projectId: store.projectId,
      projectPath: project?.path,
      repositoryUrl:
        getGitRepositoryStore(store.projectId)?.issueRepositoryUrl ??
        getGitRepositoryStore(store.projectId)?.canonicalRepositoryUrl ??
        undefined,
      repositoryProvider: getGitRepositoryStore(store.projectId)?.providerRepository?.provider,
      selectedIssueProvider: getProjectViewStore(store.projectId)?.selectedIssueProvider ?? null,
    };
  });
  const { connectedProviders, isProviderUsable } = useConnectedIssueProviders(issueProviderContext);
  const issueProvider = useMemo(() => {
    const selected = issueProviderContext.selectedIssueProvider;
    if (selected && isProviderUsable(selected)) return selected;
    return connectedProviders[0] ?? null;
  }, [connectedProviders, isProviderUsable, issueProviderContext.selectedIssueProvider]);

  const mentionProvider = useMemo<ContextMentionProvider | undefined>(() => {
    if (!workspaceId && !linkedIssue && !issueProvider && !draftComments) return undefined;
    const wsId = workspaceId;
    return {
      async search(query: string): Promise<MentionItem[]> {
        const pinnedIssue =
          linkedIssue && issueMatchesQuery(linkedIssue, query)
            ? toIssueMentionItem(linkedIssue)
            : null;
        const issueSearch =
          issueProvider && query.trim().length >= ISSUE_SEARCH_MIN_LENGTH
            ? getIssuesClient()
                .then((client) =>
                  client.searchIssues({
                    provider: issueProvider,
                    options: {
                      limit: ISSUE_SEARCH_LIMIT,
                      searchTerm: query.trim(),
                      projectId: store.projectId,
                      projectPath: issueProviderContext.projectPath,
                      repositoryUrl: issueProviderContext.repositoryUrl ?? undefined,
                    },
                  })
                )
                .catch((error: unknown) => {
                  log.warn('Failed to search issue mentions', { provider: issueProvider, error });
                  return null;
                })
            : Promise.resolve(null);

        const [files, issueResult] = await Promise.all([
          wsId
            ? getSearchClient().then((client) =>
                client.searchWorkspaceFiles({ workspaceId: wsId, query })
              )
            : Promise.resolve([]),
          issueSearch,
        ]);

        const pinnedIssueItems: MentionItem[] = [];
        const searchedIssueItems: MentionItem[] = [];
        const seenIssueIds = new Set<string>();
        if (pinnedIssue) {
          pinnedIssueItems.push(pinnedIssue);
          seenIssueIds.add(pinnedIssue.id);
        }
        if (issueResult?.success) {
          for (const issue of issueResult.data) {
            const item = toIssueMentionItem(issue);
            if (seenIssueIds.has(item.id)) continue;
            seenIssueIds.add(item.id);
            searchedIssueItems.push(item);
          }
        } else if (issueResult && !issueResult.success) {
          log.warn('Failed to search issue mentions', {
            provider: issueProvider,
            error: issueResult.error,
          });
        }

        const fileItems: MentionItem[] = files.map((file) => ({
          id: file.relativePath,
          label: file.relativePath,
          name: file.filename,
          kind: 'file',
          description: file.relativePath,
        }));

        const draftCommentCount = draftComments?.count ?? 0;
        const commentItems: MentionItem[] =
          draftCommentCount > 0 &&
          diffCommentsMention.name.toLowerCase().includes(query.trim().toLowerCase())
            ? [
                {
                  ...diffCommentsMention,
                  description:
                    draftCommentCount === 1
                      ? '1 pending comment'
                      : `${draftCommentCount} pending comments`,
                  icon: <MessageSquare size={13} />,
                },
              ]
            : [];

        return [...commentItems, ...pinnedIssueItems, ...fileItems, ...searchedIssueItems];
      },
    };
  }, [
    workspaceId,
    linkedIssue,
    issueProvider,
    draftComments,
    store.projectId,
    issueProviderContext.projectPath,
    issueProviderContext.repositoryUrl,
  ]);

  const providerId =
    conversationRegistry.get(store.taskId)?.conversations.get(store.conversationId)?.data
      .providerId ?? null;
  const providerOptions = store.providerOptions;
  const { settings } = useProviderSettings(
    providerOptions === undefined && providerId
      ? {
          host: formatHostRef(hostRefFromConnectionId(getProjectSshConnectionId(store.projectId))),
          providerId,
        }
      : null
  );
  const composerOptions =
    providerOptions ?? selectCachedProviderOptions(settings.catalogs, store.configuredOptions);
  const renderMentionIcon = useCallback(({ id, kind }: { id: string; kind: string }) => {
    if (id === diffCommentsMention.id) return <MessageSquare size={12} />;
    if (kind !== 'issue') return null;
    const target = parseIssueMentionToken(id);
    if (!target) return null;
    return <IntegrationIcon provider={target.provider} size={12} />;
  }, []);

  const querySlashItems = useCallback(
    async (query: string): Promise<CommandItem[]> => {
      const normalized = query.trim().toLowerCase();
      const commands = store.commands
        .filter((command) => commandMatchesQuery(command, normalized))
        .map((command) => ({
          ...command,
          section: SLASH_COMMANDS_SECTION,
        }));
      const prompts = promptLibrary
        .filter((prompt) => {
          if (!normalized) return true;
          return [prompt.title, prompt.prompt].some((value) =>
            value.toLowerCase().includes(normalized)
          );
        })
        .map((prompt) => ({
          id: `prompt:${prompt.id}`,
          name: prompt.title,
          label: prompt.title,
          description: promptPreview(prompt.prompt),
          behavior: 'insert-text' as const,
          insertText: prompt.prompt,
          section: SLASH_PROMPTS_SECTION,
        }));
      return [...commands, ...prompts];
    },
    [store, promptLibrary]
  );

  const a = store.affordances;
  const permissionRequest = toComposerPermission(store.permissionQueue[0]);

  return createPortal(
    <>
      <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileInputChange} />
      {!disabledReason && store.loadError && (
        <div className="border-destructive/30 bg-destructive/5 mx-3 mb-1 flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-xs">
          <span className="truncate text-foreground-muted">{store.loadError.message}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={store.historyLoading}
            onClick={() => store.retry()}
          >
            Retry
          </Button>
          {store.loadError.kind === 'session_not_found' && (
            <Button
              variant="secondary"
              size="sm"
              disabled={store.historyLoading}
              onClick={() => store.retry({ mode: 'fresh' })}
            >
              Start fresh session
            </Button>
          )}
        </div>
      )}
      <div>
        <DraftSaveWarning store={store} />
        <ChatComposer
          model={store.composerModel}
          isWorking={a.isWorking}
          canSubmit={a.canSubmit}
          onSubmit={handleSubmit}
          onSubmitWhileWorking={store.liveActionsEnabled ? handleSubmit : undefined}
          onStop={a.canCancel ? handleStop : undefined}
          permissionRequest={permissionRequest}
          permissionQueueCount={store.permissionQueue.length}
          onResolvePermission={handleResolvePermission}
          queuedPrompts={store.queuedPrompts}
          queuedPromptEdit={{
            value: store.queuedPromptEdit,
            saving: store.savingQueuedPromptEdit,
            failed: store.queuedPromptEditFailed,
            onChange: (edit) => store.setQueuedPromptEdit(edit),
          }}
          onEditQueuedPrompt={(id, text) => store.editQueuedPrompt(id, text)}
          onDeleteQueuedPrompt={(id) => store.deleteQueuedPrompt(id)}
          onReorderQueuedPrompts={(ids) => store.reorderQueuedPrompts(ids)}
          onSendQueuedPromptNow={(id) => store.sendQueuedPromptNow(id)}
          editorApiRef={editorApiRef}
          configurationControls={
            (providerId || composerOptions.length > 0) && (
              <AcpModelPicker
                options={composerOptions}
                cachedValues={providerOptions === undefined ? store.configuredOptions : undefined}
                onChange={
                  store.canSetOptions ? (id, value) => store.setOption(id, value) : undefined
                }
                providerName={providerName}
                providerIcon={
                  providerId && <AgentIcon id={providerId} size={14} className="rounded-sm" />
                }
                loading={providerOptions === undefined}
              />
            )
          }
          mcpServers={store.mcpServers}
          mentionProvider={mentionProvider}
          renderMentionIcon={renderMentionIcon}
          queryCommands={querySlashItems}
          attachments={attachments}
          onAttachmentsChange={handleAttachmentsChange}
          onAttach={store.liveActionsEnabled ? handleAttach : undefined}
          onImageFilesDropped={
            store.liveActionsEnabled ? (files) => void addImageFiles(files) : undefined
          }
          onFilesDropped={
            store.liveActionsEnabled ? (files) => void handleFilesDropped(files) : undefined
          }
          onViewImage={(att) => onViewerOpen(att.previewUrl, att.name)}
        />
      </div>
    </>,
    composerSlot
  );
});

// ── AcpChatPanel ──────────────────────────────────────────────────────────────
//
// One persistent ChatTranscript is mounted for the lifetime of this panel.
// When the active conversation changes, props.state identity changes, which
// triggers ChatTranscript's setModel effect — the Solid view swaps ChatState
// in-place without dispose/recreate, preserving per-conversation scroll.
//
// The composer subtree is keyed by conversationId; each store retains its own
// editor model while only the active conversation has a mounted editor view.

export const AcpChatPanel = observer(function AcpChatPanel() {
  const { pane } = usePaneContext();

  const activeTab = pane.resolvedTabs.find((t) => t.isActive && t.kind === 'acp-chat');
  const store = activeTab ? (activeTab.resource as AcpChatTab).store : null;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<ChatView | null>(null);
  const [composerSlot, setComposerSlot] = useState<HTMLElement | null>(null);
  const [heroSlot, setHeroSlot] = useState<HTMLElement | null>(null);
  const [overlaySlot, setOverlaySlot] = useState<HTMLElement | null>(null);
  const [viewer, setViewer] = useState<{ src?: string; alt?: string } | null>(null);
  const [mermaidViewer, setMermaidViewer] = useState<{ svg: string | null } | null>(null);
  const placementConversationRef = useRef<string | null>(null);
  const placementWasEmptyRef = useRef<boolean | null>(null);
  // True while the scroll viewport is at the tail. Defaults to true so the
  // button does not flash on mount before the first frame fires.
  const [atBottom, setAtBottom] = useState(true);

  const handleReady = useCallback((view: ChatView) => {
    viewRef.current = view;
    setComposerSlot(view.composerSlot);
    setHeroSlot(view.heroSlot);
    setOverlaySlot(view.contentOverlay);
  }, []);

  const isConversationEmpty = useObserver(() => store?.isEmpty ?? false);
  const activeConversationId = store?.conversationId ?? null;

  useEffect(() => {
    if (!store || !viewRef.current) return;
    const sameConversation = placementConversationRef.current === store.conversationId;
    const wasEmpty = placementWasEmptyRef.current === true;
    const placement = isConversationEmpty ? 'center' : 'bottom';
    viewRef.current.setComposerPlacement(placement, {
      animate: sameConversation && wasEmpty && !isConversationEmpty,
    });
    placementConversationRef.current = store.conversationId;
    placementWasEmptyRef.current = isConversationEmpty;
  }, [store, activeConversationId, isConversationEmpty, composerSlot]);

  // Bind/unbind the view handle to the active store so the store can call
  // scrollToItem on submit. Only the active store holds the handle.
  useEffect(() => {
    if (!store) return;
    store.bindView(viewRef.current);
    return () => {
      store.bindView(null);
    };
  }, [store]);

  // State-driven notification clearing: mark the active conversation as seen
  // immediately when the panel is showing it. This covers the split-pane case
  // where the same tab stays active and onActivate() does not re-fire.
  const conversationStore = useObserver(() =>
    store
      ? conversationRegistry.get(store.taskId)?.conversations.get(store.conversationId)
      : undefined
  );
  const conversationSeen = conversationStore?.seen;
  const connectionId = useObserver(() =>
    store ? getProjectSshConnectionId(store.projectId) : undefined
  );
  const host = useMemo(() => hostRefFromConnectionId(connectionId), [connectionId]);
  const { data: agents } = useAgents(host);
  const { data: metadata } = useAgentMetadata();
  const providerId = conversationStore?.data.providerId ?? null;
  const agent = agents?.find((candidate) => candidate.id === providerId) ?? null;
  const cliAuthMethod =
    agent?.capabilities.auth.kind === 'supported'
      ? agent.capabilities.auth.methods.find((method) => method.kind === 'cli-login')
      : undefined;

  const openSignInModal = useCallback(() => {
    if (!providerId || !cliAuthMethod || !store) return;
    void openModal('agentSignInModal', {
      providerId,
      methodId: cliAuthMethod.id,
      providerName: agent?.name ?? providerId,
      host,
    }).then((outcome) => {
      if (outcome.success) {
        if (store.loadError?.kind === 'auth_required') store.retry();
      }
    });
  }, [agent?.name, cliAuthMethod, host, providerId, store]);

  useEffect(() => {
    if (conversationStore && !conversationStore.seen) {
      conversationStore.markSeen();
    }
  }, [conversationStore, conversationSeen]);

  useEffect(() => {
    if (!store) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const root = rootRef.current;
      if (!root || !eventComposedPathContains(event, root)) return;

      const commandId = chatViewCommandForShortcut(event);
      if (!commandId) return;
      if (!executeChatViewCommand(viewRef.current, commandId)) return;

      event.preventDefault();
      event.stopPropagation();
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
    };
  }, [store]);

  const handleViewerOpen = useCallback((src?: string, alt?: string) => {
    setViewer({ src, alt });
  }, []);
  const agentIconSrc = useAgentIconSrc(
    store
      ? conversationRegistry.get(store.taskId)?.conversations.get(store.conversationId)?.data
          .providerId
      : undefined
  );

  const transcriptCommands = useMemo<ChatCommands>(() => {
    const fileCommands = store
      ? createTranscriptFileCommands({ projectId: store.projectId, taskId: store.taskId })
      : null;
    return {
      onViewImage: (arg) => {
        if (arg.attachment.dataUrl || !store) {
          handleViewerOpen(arg.attachment.dataUrl, arg.attachment.name);
          return;
        }
        void resolveAttachmentDataUrl(store, arg.attachment.id).then((src) =>
          handleViewerOpen(src ?? undefined, arg.attachment.name)
        );
      },
      resolveAttachment: (attachment) =>
        store ? resolveAttachmentDataUrl(store, attachment.id) : Promise.resolve(null),
      onViewMermaid: (arg) => {
        setMermaidViewer({
          svg: store?.chatContext.sharedCaches.renderMermaid(arg.chart) ?? null,
        });
      },
      classifyLink: fileCommands?.classifyLink,
      onOpenFile: fileCommands?.onOpenFile,
      onOpenSubagent: ({ sessionId, title }) => {
        if (!store) return;
        openSubagentTab(store.projectId, store.taskId, {
          conversationId: store.conversationId,
          sessionId,
          title,
        });
      },
      subagentIcon: () => agentIconSrc,
      onClickMention: (arg: Parameters<NonNullable<ChatCommands['onClickMention']>>[0]) => {
        if (!store) return;
        if (arg.kind === 'file') {
          fileCommands?.openMentionFile(arg.id, arg.literalBackslash);
          return;
        }
        if (arg.kind === 'issue') {
          const target = parseIssueMentionToken(arg.id);
          if (!target) return;
          const source = resolveIssueMentionSource(
            target,
            getRegisteredTaskData(store.projectId, store.taskId)?.linkedIssue
          );
          if (!source) return;
          void getIssuesClient()
            .then((client) =>
              client.getIssueContext({
                provider: target.provider,
                options: {
                  identifier: source.identifier,
                  accountId: source.accountId,
                  issueUrl: source.issueUrl,
                  projectId: store.projectId,
                },
              })
            )
            .then((result) => {
              if (result.success && result.data.url) {
                void openExternal(result.data.url);
              }
            });
        }
      },
    };
  }, [store, handleViewerOpen, agentIconSrc]);

  if (!store) return null;

  const unavailableWithoutTranscript =
    store.loadError?.kind === 'unavailable' && store.messageCount === 0;
  const showComposer =
    store.loadError?.kind !== 'auth_required' && (store.historyKnown || store.messageCount > 0);
  const showBlockingOverlay =
    !showComposer &&
    (store.historyLoading ||
      (store.loadError !== null && store.loadError.kind !== 'unavailable') ||
      unavailableWithoutTranscript);
  const showHero = showComposer && store.isEmpty && store.loadError === null;

  return (
    <div ref={rootRef} className="surface-paper relative h-full overflow-hidden bg-(--em-surface)">
      <ChatTranscript
        context={store.chatContext}
        state={store.chatState}
        composer="slot"
        composerPlacement={store.isEmpty ? 'center' : 'bottom'}
        contentOverlay
        stickToBottom
        pinUserMessages
        onReady={handleReady}
        commands={transcriptCommands}
        onAtBottomChange={setAtBottom}
        style={{ position: 'absolute', inset: 0 }}
      />

      {/* Authentication errors own the content area so sign-in remains accessible even after
          attachment. Otherwise, show the composer as soon as history is known. */}
      {overlaySlot &&
        showBlockingOverlay &&
        createPortal(
          <div
            // The library-owned overlay slot is pointer-events: none by design;
            // opt back in so the Sign in / Retry buttons are clickable.
            className={`pointer-events-auto absolute inset-0 flex items-center justify-center text-sm text-foreground-muted ${
              showBlockingOverlay ? 'bg-(--em-surface)' : ''
            }`}
            aria-live="polite"
          >
            {store.loadError?.kind === 'unavailable' ? (
              <div className="flex max-w-md flex-col items-center gap-2 px-6 text-center">
                <span className="text-foreground">Chat unavailable</span>
                <span className="text-xs text-foreground-muted">{store.loadError.message}</span>
              </div>
            ) : store.loadError !== null ? (
              store.loadError.kind === 'auth_required' ? (
                <div className="flex max-w-md flex-col items-center gap-2 px-6 text-center">
                  <span className="text-foreground">
                    {agent?.name ?? 'This agent'} needs you to sign in.
                  </span>
                  <span className="text-xs text-foreground-muted">
                    {cliAuthMethod?.description ?? store.loadError.message}
                  </span>
                  <div className="mt-1 flex gap-2">
                    {cliAuthMethod && (
                      <Button variant="primary" size="sm" onClick={openSignInModal}>
                        Sign in
                      </Button>
                    )}
                    <Button variant="secondary" size="sm" onClick={() => store.retry()}>
                      Retry
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex max-w-md flex-col items-center gap-2 px-6 text-center">
                  <span className="text-foreground">Failed to load chat.</span>
                  <span className="text-xs text-foreground-muted">{store.loadError.message}</span>
                  <Button
                    variant="secondary"
                    size="sm"
                    className="mt-1"
                    onClick={() => store.retry()}
                  >
                    Retry
                  </Button>
                  {store.loadError.kind === 'session_not_found' && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => store.retry({ mode: 'fresh' })}
                    >
                      Start fresh session
                    </Button>
                  )}
                </div>
              )
            ) : (
              'Loading chat...'
            )}
          </div>,
          overlaySlot
        )}

      {showHero &&
        heroSlot &&
        createPortal(
          <div className="px-4 text-center">
            <h1 className="text-2xl tracking-tight text-foreground">What are we building today?</h1>
          </div>,
          heroSlot
        )}

      {showComposer && composerSlot && (
        <ComposerForStore
          key={store.conversationId}
          store={store}
          composerSlot={composerSlot}
          providerName={
            agent?.name ??
            metadata?.find(({ id }) => id === providerId)?.name ??
            providerId ??
            undefined
          }
          onViewerOpen={handleViewerOpen}
        />
      )}

      {showComposer &&
        composerSlot &&
        !atBottom &&
        createPortal(
          <div className="pointer-events-none absolute inset-x-0 bottom-full mb-2 flex justify-center">
            <Button
              variant="secondary"
              icon
              aria-label="Scroll to bottom"
              onClick={() => viewRef.current?.scrollToBottom({ behavior: 'smooth' })}
              className="pointer-events-auto rounded-full shadow-md"
            >
              <ArrowDown />
            </Button>
          </div>,
          composerSlot
        )}

      <ImageViewerDialog
        open={!!viewer}
        onOpenChange={(open) => {
          if (!open) setViewer(null);
        }}
        src={viewer?.src}
        alt={viewer?.alt}
      />
      <MermaidViewerDialog
        open={!!mermaidViewer}
        onOpenChange={(open) => {
          if (!open) setMermaidViewer(null);
        }}
        svg={mermaidViewer?.svg ?? null}
      />
    </div>
  );
});

function eventComposedPathContains(event: Event, element: HTMLElement): boolean {
  if (event.composedPath().includes(element)) return true;
  return event.target instanceof Node && element.contains(event.target);
}
