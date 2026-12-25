import { Button } from '@react/primitives/button';
import { cx } from '@styles/utilities/cx';
import {
  ArrowUp,
  Check,
  ChevronRight,
  CircleAlert,
  Info,
  ListTodo,
  Paperclip,
  ShieldCheck,
  X,
} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { DropdownMenu } from '@/react/primitives/dropdown-menu';
import { Popover } from '@/react/primitives/popover';
import { Select } from '@/react/primitives/select';
import { Tooltip } from '@/react/primitives/tooltip';
import { ComboboxPopover } from '../combobox-popover';
import { McpIcon } from '../mcp-icon/mcp-icon';
import { PromptEditor } from '../prompt-editor/prompt-editor';
import type { PromptEditorModel } from '../prompt-editor/prompt-editor-model';
import type {
  CommandItem,
  ContextMentionProvider,
  MentionItem,
  PromptEditorRef,
  RenderMentionIcon,
} from '../prompt-editor/types';
import { ContextUsageIndicator } from './context-usage-indicator';
import type { ContextUsage } from './context-usage-indicator';
import { PermissionBand } from './permission-band';
import type { ComposerPermissionRequest } from './permission-band';
import { QueuedPromptsBand } from './queued-prompts-band';
import type { ComposerQueuedPrompt } from './queued-prompts-band';
import * as styles from './chat-composer.css';
import { composerThemeScope } from './composer-contract.css';

export type { MentionItem, CommandItem };
export type {
  MentionKind,
  CommandBehavior,
  ContextMentionProvider,
  PromptEditorRef,
  RenderMentionIcon,
} from '../prompt-editor/types';
export type { ContextUsage } from './context-usage-indicator';
export type { ComposerQueuedPrompt } from './queued-prompts-band';

export type ComposerNoticeVariant = 'error' | 'warning' | 'info';

export interface ComposerNotice {
  variant: ComposerNoticeVariant;
  title?: string;
  message: string;
  /** When provided, renders a dismiss button. */
  onDismiss?: () => void;
}

/**
 * Map an ACP stop reason to a composer notice. Returns null for reasons that
 * are not user-facing errors (end_turn, cancelled, unknown). Accepts a plain
 * string so callers can forward the ACP StopReason without this package
 * importing the ACP SDK.
 */
export function stopReasonNotice(reason: string): ComposerNotice | null {
  switch (reason) {
    case 'max_turn_requests':
      return {
        variant: 'error',
        title: 'Turn limit reached',
        message:
          'The agent hit the maximum number of turn requests. Send a new message to continue.',
      };
    case 'max_tokens':
      return {
        variant: 'error',
        title: 'Response truncated',
        message: 'The response was cut off after reaching the maximum token limit.',
      };
    case 'refusal':
      return {
        variant: 'error',
        title: 'Request refused',
        message: 'The agent declined to continue with this request.',
      };
    default:
      return null;
  }
}

// ── Attachment types ──────────────────────────────────────────────────────────

const imageFileExtension = /\.(?:avif|bmp|gif|heic|heif|jpe?g|png|svg|tiff?|webp)$/i;

export interface ComposerAttachment {
  id: string;
  name: string;
  /** Absolute or relative path — populated by the host for file-kind attachments. */
  path?: string;
  kind: 'image' | 'file';
  /**
   * Image source for the preview `<img>`. A `data:` URL for dropped images
   * (so the bytes can be forwarded to the agent); needs no `revokeObjectURL`.
   */
  previewUrl?: string;
  /** MIME type of the image (e.g. `image/png`) — used when sending to the agent. */
  mimeType?: string;
}

// ── Model option types ────────────────────────────────────────────────────────

/** Minimal model descriptor the composer needs to render the model selector. */
export interface ComposerModelOption {
  name: string;
  description?: string;
  /** Optional capability metadata shown in the hover card detail. */
  modelFeatures?: {
    contextWindowSize?: number;
    speed?: number;
    intelligence?: number;
  };
}

// ── Effort option types ───────────────────────────────────────────────────────

/** Minimal effort/thought-level descriptor the composer needs to render the effort submenu. */
export interface ComposerEffortOption {
  name: string;
  description?: string;
}

// ── Permission mode option types ──────────────────────────────────────────────

/** Minimal mode descriptor the composer needs to render the permission-mode selector. */
export interface ComposerPermissionModeOption {
  name: string;
  description?: string;
}

/** Minimal collaboration-mode descriptor, such as Codex Default / Plan. */
export interface ComposerCollaborationModeOption {
  name: string;
  description?: string;
}

export interface ComposerMcpServer {
  name: string;
  transport?: string;
  startupError?: string;
}

// ── Props ─────────────────────────────────────────────────────────────────────

export type ComposerQueuedPromptEdit = {
  prompt: ComposerQueuedPrompt;
  text: string;
};

export interface ChatComposerProps {
  disabled?: boolean;
  isWorking?: boolean;
  /** False while the session is still starting up. Blocks Send/Enter but keeps the editor typeable. */
  canSubmit?: boolean;
  /** Hide the submit/stop control for draft-only composer surfaces. */
  showSubmitButton?: boolean;
  /** Override the idle editor placeholder. Disabled/working placeholders still take precedence. */
  placeholder?: string;

  /** Additional host-owned provider configuration controls. */
  configurationControls?: React.ReactNode;
  modelOptions?: Record<string, ComposerModelOption> | null;
  selectedModel?: string;
  onModelChange?: (modelId: string) => void;

  effortOptions?: Record<string, ComposerEffortOption> | null;
  selectedEffort?: string;
  onEffortChange?: (effortId: string) => void;

  permissionModeOptions?: Record<string, ComposerPermissionModeOption> | null;
  selectedPermissionMode?: string;
  onPermissionModeChange?: (modeId: string) => void;

  collaborationModeOptions?: Record<string, ComposerCollaborationModeOption> | null;
  selectedCollaborationMode?: string;
  onCollaborationModeChange?: (modeId: string) => void;
  mcpServers?: ComposerMcpServer[];

  onSubmit: (text: string) => void;
  /** Called whenever the editor serialized plain text changes. */
  onInputChange?: (text: string) => void;
  /**
   * Called instead of onSubmit when the user attempts to send while the
   * session is actively working (isWorking === true). Lets the host queue,
   * confirm interruption, or otherwise resolve the conflict.
   * When absent, submit attempts while working are silently ignored.
   */
  onSubmitWhileWorking?: (text: string) => void;
  onStop?: () => void;
  onAttach?: () => void;
  /** Context-window usage data for the toolbar donut indicator. Hidden when null/undefined. */
  contextUsage?: ContextUsage | null;

  /** Host-controlled attachment list. */
  attachments?: ComposerAttachment[];
  /** Called with the remaining attachments when the user removes one. */
  onAttachmentsChange?: (next: ComposerAttachment[]) => void;
  /**
   * Called with pasted or dropped image files. The host owns uploading and adding
   * preview attachments.
   */
  onImageFilesDropped?: (files: File[]) => void;
  /**
   * Called whenever files are dropped onto the composer.
   * The host should resolve real filesystem paths and insert non-image files
   * as path mentions via the `editorApiRef` (using `insertMention`).
   */
  onFilesDropped?: (files: File[]) => void;

  /**
   * Optional ref forwarded to the inner PromptEditor imperative API, giving
   * the host access to `insertMention` (and focus/clear/getText).
   */
  editorApiRef?: React.Ref<PromptEditorRef>;
  /** Conversation-owned editing model. The owner clears on submit. */
  model?: PromptEditorModel;

  /**
   * Called when the user clicks an image attachment thumbnail in the preview
   * strip above the editor. Host can use this to open an image viewer dialog.
   */
  onViewImage?: (att: ComposerAttachment) => void;

  /** Typed provider for @ mention suggestions. */
  mentionProvider?: ContextMentionProvider;
  /** Optional host renderer for inline mention pill icons. */
  renderMentionIcon?: RenderMentionIcon;
  /** Async callback returning / command suggestions for the given query. */
  queryCommands?: (query: string) => Promise<CommandItem[]>;
  /** Session-state notice shown flush above the input (e.g. ACP stop reasons). */
  notice?: ComposerNotice | null;
  /**
   * Pending ACP permission request to show in the band above the input.
   * When present, the notice band is replaced by the permission band.
   * Pass null/undefined when no request is pending.
   */
  permissionRequest?: ComposerPermissionRequest | null;
  /** Total number of queued permission requests. Drives the "1 of N" counter. */
  permissionQueueCount?: number;
  /** Called with the chosen optionId when the user resolves a permission request. */
  onResolvePermission?: (optionId: string) => void;

  /** Prompts accepted while the agent is busy and waiting to be sent. */
  queuedPrompts?: ComposerQueuedPrompt[];
  /** A conversation can own the edit so it can recover it on agent exit. */
  queuedPromptEdit?: {
    value: ComposerQueuedPromptEdit | null;
    failed?: boolean;
    saving: boolean;
    onChange: (edit: ComposerQueuedPromptEdit | null) => void;
  };
  /** Return false on failure. A controlled editor's owner clears the edit after a successful save. */
  onEditQueuedPrompt?: (id: string, text: string) => void | boolean | Promise<boolean>;
  onDeleteQueuedPrompt?: (id: string) => void;
  onReorderQueuedPrompts?: (ids: string[]) => void;
  onSendQueuedPromptNow?: (id: string) => void;
  className?: string;
}

// ── Internal model item type ──────────────────────────────────────────────────

interface ModelItem {
  id: string;
  name: string;
  description?: string;
  modelFeatures?: ComposerModelOption['modelFeatures'];
}

// ── Model detail hover card ───────────────────────────────────────────────────

function ModelDetailCard({ item }: { item: ModelItem }) {
  const { name, description, modelFeatures } = item;
  const hasFeatures =
    modelFeatures &&
    (modelFeatures.contextWindowSize !== undefined ||
      modelFeatures.speed !== undefined ||
      modelFeatures.intelligence !== undefined);

  return (
    <div className={styles.modelDetailCard}>
      <p className={styles.modelDetailName}>{name}</p>
      {description && <p className={styles.modelDetailDesc}>{description}</p>}
      {hasFeatures && (
        <div className={styles.modelDetailFeatures}>
          {modelFeatures?.contextWindowSize !== undefined && (
            <ModelFeatureRow
              label="Context"
              value={formatContextWindow(modelFeatures.contextWindowSize)}
            />
          )}
          {modelFeatures?.speed !== undefined && (
            <ModelFeatureRow label="Speed" value={<BarMeter value={modelFeatures.speed} />} />
          )}
          {modelFeatures?.intelligence !== undefined && (
            <ModelFeatureRow
              label="Intelligence"
              value={<BarMeter value={modelFeatures.intelligence} />}
            />
          )}
        </div>
      )}
    </div>
  );
}

function ModelFeatureRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className={styles.modelDetailRow}>
      <span className={styles.modelDetailLabel}>{label}</span>
      <span className={styles.modelDetailValue}>{value}</span>
    </div>
  );
}

/** Five dots for a 1-5 rating, the scale provider plugins use. */
function BarMeter({ value }: { value: number }) {
  const filled = Math.round(Math.max(0, Math.min(5, value)));
  return (
    <span className={styles.barMeter}>
      {Array.from({ length: 5 }, (_, i) => (
        <span key={i} className={i < filled ? styles.barDotFilled : styles.barDotEmpty} />
      ))}
    </span>
  );
}

function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(0)}M tokens`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}K tokens`;
  return `${tokens} tokens`;
}

// ── Notice band ───────────────────────────────────────────────────────────────

function NoticeBand({ notice }: { notice: ComposerNotice }) {
  return (
    <div className={styles.noticeBand({ variant: notice.variant })}>
      <div className={styles.noticeBandBody}>
        <div className={styles.noticeBandHeader}>
          <CircleAlert style={{ width: '0.875rem', height: '0.875rem', flexShrink: 0 }} />
          {notice.title && <p className={styles.noticeBandTitle}>{notice.title}</p>}
        </div>
        <p
          className={cx(styles.noticeBandMessage, notice.title && styles.noticeBandMessageIndented)}
        >
          {notice.message}
        </p>
      </div>
      {notice.onDismiss && (
        <button
          type="button"
          aria-label="Dismiss notice"
          onClick={notice.onDismiss}
          className={styles.noticeDismiss}
        >
          <X style={{ width: '0.875rem', height: '0.875rem' }} />
        </button>
      )}
    </div>
  );
}

interface ComposerModeItem {
  id: string;
  name: string;
  description?: string;
}

interface ComposerModeSelectProps {
  items: ComposerModeItem[];
  selectedId?: string;
  onChange?: (id: string) => void;
  disabled: boolean;
  isFirst: boolean;
  ariaLabel: string;
  placeholder: string;
  icon: React.ReactNode;
}

function ComposerModeSelect({
  items,
  selectedId,
  onChange,
  disabled,
  isFirst,
  ariaLabel,
  placeholder,
  icon,
}: ComposerModeSelectProps) {
  const selected = items.find((item) => item.id === selectedId) ?? null;

  return (
    <Select.Root
      value={selectedId}
      onValueChange={(id) => {
        if (id !== null) onChange?.(id);
      }}
      disabled={disabled}
    >
      <Select.Trigger
        aria-label={ariaLabel}
        className={isFirst ? styles.permissionModeTrigger : undefined}
      >
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '0.25rem',
            color: selected ? 'var(--em-foreground)' : 'var(--em-foreground-muted)',
            fontSize: 'var(--em-text-xs)',
            lineHeight: 1.25,
          }}
        >
          {icon}
          {selected?.name ?? placeholder}
        </span>
      </Select.Trigger>
      <Select.Content
        align="start"
        width="trigger"
        className={composerThemeScope}
        style={{
          width: 'min(18rem, var(--available-width, 18rem))',
          minWidth: 0,
          maxWidth: '18rem',
        }}
      >
        {items.map((item) => (
          <Select.Item key={item.id} value={item.id}>
            <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <span
                style={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  fontSize: 'var(--em-text-sm)',
                }}
              >
                {item.name}
              </span>
              {item.description && (
                <span
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontSize: 'var(--em-text-xs)',
                    color: 'var(--em-foreground-muted)',
                  }}
                >
                  {item.description}
                </span>
              )}
            </span>
          </Select.Item>
        ))}
      </Select.Content>
    </Select.Root>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function ChatComposer({
  disabled = false,
  isWorking = false,
  canSubmit = true,
  showSubmitButton = true,
  placeholder,
  configurationControls,
  modelOptions,
  selectedModel,
  onModelChange,
  effortOptions,
  selectedEffort,
  onEffortChange,
  permissionModeOptions,
  selectedPermissionMode,
  onPermissionModeChange,
  collaborationModeOptions,
  selectedCollaborationMode,
  onCollaborationModeChange,
  mcpServers = [],
  onSubmit,
  onInputChange,
  onSubmitWhileWorking,
  onStop,
  onAttach,
  contextUsage,
  attachments = [],
  onAttachmentsChange,
  onImageFilesDropped,
  onFilesDropped,
  editorApiRef,
  model,
  mentionProvider,
  renderMentionIcon,
  queryCommands,
  onViewImage,
  notice,
  permissionRequest,
  permissionQueueCount = 1,
  onResolvePermission,
  queuedPrompts = [],
  queuedPromptEdit,
  onEditQueuedPrompt,
  onDeleteQueuedPrompt,
  onReorderQueuedPrompts,
  onSendQueuedPromptNow,
  className,
}: ChatComposerProps) {
  const mcpFailureCount = mcpServers.filter((server) => server.startupError).length;
  const editorRef = useRef<PromptEditorRef | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [editorText, setEditorText] = useState('');
  const [localQueuedEdit, setLocalQueuedEdit] = useState<ComposerQueuedPromptEdit | null>(null);
  const queuedEdit = queuedPromptEdit ? queuedPromptEdit.value : localQueuedEdit;
  const setQueuedEdit = queuedPromptEdit ? queuedPromptEdit.onChange : setLocalQueuedEdit;
  const editingPrompt = queuedEdit?.prompt ?? null;
  const editingPromptId = editingPrompt?.id;
  const queuedEditText = queuedEdit?.text ?? '';
  const [savingLocalQueuedEdit, setSavingLocalQueuedEdit] = useState(false);
  const savingQueuedEdit = queuedPromptEdit?.saving ?? savingLocalQueuedEdit;
  const [localEditFailed, setLocalEditFailed] = useState(false);
  const queuedEditFailed = queuedPromptEdit?.failed ?? localEditFailed;
  const queuedEditorRef = useRef<PromptEditorRef | null>(null);
  const queuedEditInFlight = useRef(false);
  const wasEditingQueuedPrompt = useRef(false);

  useEffect(() => {
    if (editingPromptId) {
      if (!savingQueuedEdit) queuedEditorRef.current?.focus();
    } else if (wasEditingQueuedPrompt.current) {
      editorRef.current?.focus();
    }
    wasEditingQueuedPrompt.current = editingPromptId !== undefined;
  }, [editingPromptId, savingQueuedEdit, queuedEditFailed]);

  const finishQueuedEdit = () => setQueuedEdit(null);

  const startQueuedEdit = (prompt: ComposerQueuedPrompt) => {
    if (disabled || editingPrompt || savingQueuedEdit || queuedEditInFlight.current) return;
    setLocalEditFailed(false);
    setQueuedEdit({ prompt, text: prompt.text });
  };

  const canSaveQueuedEdit =
    !disabled &&
    !savingQueuedEdit &&
    !!editingPrompt &&
    queuedPrompts.some((prompt) => prompt.id === editingPrompt.id) &&
    (!!queuedEditText.trim() || !!editingPrompt.hasAttachments);

  const saveQueuedEdit = async (text: string) => {
    if (!editingPrompt || !canSaveQueuedEdit || !onEditQueuedPrompt || queuedEditInFlight.current) {
      return;
    }
    queuedEditInFlight.current = true;
    setLocalEditFailed(false);
    if (!queuedPromptEdit) setSavingLocalQueuedEdit(true);
    try {
      if ((await onEditQueuedPrompt(editingPrompt.id, text)) === false) {
        setLocalEditFailed(true);
      } else if (!queuedPromptEdit) {
        finishQueuedEdit();
      }
    } catch {
      setLocalEditFailed(true);
    } finally {
      queuedEditInFlight.current = false;
      if (!queuedPromptEdit) setSavingLocalQueuedEdit(false);
    }
  };

  // Retain the last notice so its content stays rendered while the band
  // collapses out, letting the exit transition play before unmount.
  const [retainedNotice, setRetainedNotice] = useState<ComposerNotice | null>(notice ?? null);
  useEffect(() => {
    if (notice) setRetainedNotice(notice);
  }, [notice]);

  const handleSubmit = (text: string) => {
    // Allow image-only sends: a message with attachments but no text is valid.
    const hasImages = attachments.some((a) => a.kind === 'image');
    if (!text.trim() && !hasImages) return;
    // While the agent is actively working, route to the host's conflict handler
    // (e.g. queueing or a cancel-and-send confirmation) instead of submitting.
    if (isWorking) {
      onSubmitWhileWorking?.(text);
      return;
    }
    if (disabled || !canSubmit) return;
    onSubmit(text);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (disabled || editingPrompt) return;
    const imageFiles = Array.from(e.clipboardData.items).flatMap((item) => {
      if (item.kind !== 'file') return [];
      const file = item.getAsFile();
      if (!file) return [];
      const mimeType = (item.type || file.type).toLowerCase();
      return mimeType.startsWith('image/') || imageFileExtension.test(file.name) ? [file] : [];
    });
    if (imageFiles.length === 0) return;

    if (!e.clipboardData.types.some((type) => type.startsWith('text/'))) e.preventDefault();
    onImageFilesDropped?.(imageFiles);
  };

  // ── Drag-and-drop ───────────────────────────────────────────────────────────

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!disabled && !editingPrompt && !dragActive) setDragActive(true);
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    // Only clear when leaving the root element itself (not a child).
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragActive(false);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files);
    if (disabled || editingPrompt || files.length === 0) return;

    const imageFiles = files.filter((f) => f.type.startsWith('image/'));
    if (imageFiles.length > 0) onImageFilesDropped?.(imageFiles);

    onFilesDropped?.(files);
  };

  // ── Attachment removal ──────────────────────────────────────────────────────

  const removeAttachment = (id: string) => {
    onAttachmentsChange?.(attachments.filter((a) => a.id !== id));
  };

  const imageAttachments = attachments.filter((a) => a.kind === 'image');
  const canQueuePrompt =
    isWorking &&
    !!onSubmitWhileWorking &&
    (editorText.trim().length > 0 || imageAttachments.length > 0);

  // ── Model items ─────────────────────────────────────────────────────────────

  const modelItems: ModelItem[] = modelOptions
    ? Object.entries(modelOptions).map(([id, opt]) => ({ id, ...opt }))
    : [];

  // ── Effort items ─────────────────────────────────────────────────────────────

  interface EffortItem {
    id: string;
    name: string;
    description?: string;
  }

  const effortItems: EffortItem[] = effortOptions
    ? Object.entries(effortOptions).map(([id, opt]) => ({ id, ...opt }))
    : [];

  const selectedEffortItem =
    selectedEffort !== undefined
      ? (effortItems.find((e) => e.id === selectedEffort) ?? null)
      : null;

  // ── Permission mode items ────────────────────────────────────────────────────

  const permissionModeItems: ComposerModeItem[] = permissionModeOptions
    ? Object.entries(permissionModeOptions).map(([id, opt]) => ({ id, ...opt }))
    : [];
  const collaborationModeItems: ComposerModeItem[] = collaborationModeOptions
    ? Object.entries(collaborationModeOptions).map(([id, opt]) => ({ id, ...opt }))
    : [];
  const collaborationModeIsFirst = modelItems.length === 0;
  const permissionModeIsFirst = collaborationModeItems.length === 0 && modelItems.length === 0;

  const canShowQueuedPrompts =
    (queuedPrompts.length > 0 || !!editingPrompt) &&
    !!onEditQueuedPrompt &&
    !!onDeleteQueuedPrompt &&
    !!onReorderQueuedPrompts &&
    !!onSendQueuedPromptNow;
  // The permission band takes priority over the notice band.
  const hasBand = canShowQueuedPrompts || !!(permissionRequest ?? notice);
  const shouldHandleSubmitAttempt = !disabled && (isWorking ? !!onSubmitWhileWorking : canSubmit);
  const stopButton = (
    <Button
      variant="primary"
      tone="destructive"
      size="xs"
      icon
      className={styles.sendButtonRound}
      onClick={onStop}
      aria-label="Stop generation"
    >
      <span className={styles.stopIcon} aria-hidden="true" />
    </Button>
  );
  const resolvedPlaceholder = disabled
    ? 'Session closed'
    : isWorking
      ? 'Add a follow-up'
      : (placeholder ?? 'Send a message, tag @files or use /commands');

  return (
    <div className={cx(styles.composerRoot, composerThemeScope, className)}>
      {canShowQueuedPrompts && (
        <QueuedPromptsBand
          prompts={queuedPrompts}
          onEdit={startQueuedEdit}
          editingPrompt={editingPrompt}
          onDiscardEdit={finishQueuedEdit}
          disabled={disabled}
          savingEdit={savingQueuedEdit}
          editFailed={queuedEditFailed}
          onDelete={onDeleteQueuedPrompt}
          onReorder={onReorderQueuedPrompts}
          onSendNow={onSendQueuedPromptNow}
          connectToBandBelow={!!(permissionRequest && onResolvePermission)}
        />
      )}

      {/* Permission band — shown when the agent is awaiting user approval. */}
      {permissionRequest && onResolvePermission && (
        <PermissionBand
          request={permissionRequest}
          queueCount={permissionQueueCount}
          onResolve={onResolvePermission}
        />
      )}

      {/* Notice band — height + opacity animate on enter/exit via the
          grid-rows 0fr↔1fr technique so add/remove transitions are smooth.
          Hidden when the permission band is active. */}
      {!permissionRequest && (
        <div
          className={cx(
            styles.noticeAnimWrapper,
            notice ? styles.noticeAnimVisible : styles.noticeAnimHidden
          )}
          aria-hidden={!notice}
        >
          <div className={styles.noticeOverflowClip}>
            {retainedNotice && <NoticeBand notice={retainedNotice} />}
          </div>
        </div>
      )}

      <div
        className={styles.composerShell({ hasBand: !!hasBand, dragActive })}
        onPaste={handlePaste}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {!editingPrompt && imageAttachments.length > 0 && (
          <div className={styles.attachmentStrip}>
            {imageAttachments.map((att) => (
              <div key={att.id} className={styles.attachmentThumb} data-attachment-thumb>
                <button
                  type="button"
                  aria-label={`View image: ${att.name}`}
                  onClick={() => onViewImage?.(att)}
                  className={styles.attachmentThumbBtn}
                >
                  <img src={att.previewUrl} alt={att.name} className={styles.attachmentThumbImg} />
                </button>
                <button
                  type="button"
                  aria-label={`Remove ${att.name}`}
                  onClick={() => removeAttachment(att.id)}
                  className={styles.attachmentRemoveBtn}
                >
                  <X style={{ width: '0.625rem', height: '0.625rem' }} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div hidden={!!editingPrompt}>
          <PromptEditor
            model={model}
            viewportClassName={styles.editorArea}
            ref={(handle) => {
              editorRef.current = handle;
              if (handle) setEditorText(handle.getText());
              if (editorApiRef) {
                if (typeof editorApiRef === 'function') {
                  editorApiRef(handle);
                } else {
                  (editorApiRef as React.MutableRefObject<PromptEditorRef | null>).current = handle;
                }
              }
            }}
            placeholder={resolvedPlaceholder}
            disabled={disabled || !!editingPrompt}
            onChange={(text) => {
              setEditorText(text);
              onInputChange?.(text);
            }}
            onSubmit={shouldHandleSubmitAttempt ? handleSubmit : undefined}
            clearOnSubmit={model ? false : undefined}
            mentionProvider={mentionProvider}
            renderMentionIcon={renderMentionIcon}
            queryCommands={queryCommands}
            popupClassName={composerThemeScope}
          />
        </div>
        {editingPrompt && (
          <PromptEditor
            ref={queuedEditorRef}
            value={queuedEditText}
            startAtEnd
            viewportClassName={styles.editorArea}
            placeholder="Edit queued prompt"
            ariaLabel="Edit queued prompt"
            onEscape={finishQueuedEdit}
            disabled={disabled || savingQueuedEdit}
            onChange={(text) => {
              setLocalEditFailed(false);
              setQueuedEdit({ prompt: editingPrompt, text });
            }}
            onSubmit={canSaveQueuedEdit ? (text) => void saveQueuedEdit(text) : undefined}
            clearOnSubmit={false}
            allowEmptySubmit={editingPrompt.hasAttachments}
            renderMentionIcon={renderMentionIcon}
            queryMentions={async (query) => {
              const items = await mentionProvider?.search(query);
              return items?.filter((item) => item.kind === 'file') ?? [];
            }}
            popupClassName={composerThemeScope}
          />
        )}
        <div className={styles.toolbar}>
          <div className={styles.toolbarLeft}>
            {modelItems.length > 0 && (
              <ComboboxPopover<ModelItem>
                items={modelItems}
                value={selectedModel ?? null}
                onValueChange={(id) => onModelChange?.(id)}
                itemToKey={(item) => item.id}
                itemToLabel={(item) => item.name}
                disabled={disabled || !onModelChange}
                searchPlaceholder="Search models…"
                contentClassName={composerThemeScope}
                contentStyle={{ minWidth: '12.5rem' }}
                renderTrigger={(selected) => (
                  <span
                    style={{
                      display: 'inline-flex',
                      minWidth: 0,
                      alignItems: 'center',
                      gap: '0.375rem',
                      color: selected ? 'var(--em-foreground)' : 'var(--em-foreground-muted)',
                      fontSize: 'var(--em-text-xs)',
                      lineHeight: 1,
                    }}
                  >
                    <span
                      style={{
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        lineHeight: 1.25,
                      }}
                    >
                      {selected?.name ?? 'Model…'}
                      {selected && selectedEffortItem ? (
                        <span className={styles.selectedModelEffort}>
                          {' '}
                          {selectedEffortItem.name}
                        </span>
                      ) : null}
                    </span>
                  </span>
                )}
                renderItem={(item) => (
                  <span
                    style={{
                      flex: '1 1 0%',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: 'var(--em-text-sm)',
                    }}
                  >
                    {item.name}
                  </span>
                )}
                renderItemDetail={(item) => <ModelDetailCard item={item} />}
                renderFooter={
                  effortItems.length > 0
                    ? () => (
                        <DropdownMenu.Root>
                          <DropdownMenu.Trigger
                            className={styles.effortRow}
                            disabled={disabled || !onEffortChange}
                          >
                            <span className={styles.effortRowLabel}>Effort</span>
                            <span className={styles.effortRowValue}>
                              {selectedEffortItem?.name ?? 'Default'}
                              <ChevronRight
                                style={{ width: '0.75rem', height: '0.75rem', flexShrink: 0 }}
                              />
                            </span>
                          </DropdownMenu.Trigger>
                          <DropdownMenu.Content
                            className={composerThemeScope}
                            side="right"
                            align="start"
                            sideOffset={4}
                          >
                            <DropdownMenu.RadioGroup
                              value={selectedEffort}
                              onValueChange={(v) => onEffortChange?.(String(v))}
                            >
                              {effortItems.map((e) => (
                                <DropdownMenu.RadioItem key={e.id} value={e.id}>
                                  {e.name}
                                </DropdownMenu.RadioItem>
                              ))}
                            </DropdownMenu.RadioGroup>
                          </DropdownMenu.Content>
                        </DropdownMenu.Root>
                      )
                    : undefined
                }
              />
            )}
            {collaborationModeItems.length > 0 && (
              <ComposerModeSelect
                items={collaborationModeItems}
                selectedId={selectedCollaborationMode}
                onChange={onCollaborationModeChange}
                disabled={disabled || !onCollaborationModeChange}
                isFirst={collaborationModeIsFirst}
                ariaLabel="Collaboration mode"
                placeholder="Collaboration…"
                icon={<ListTodo style={{ width: '0.75rem', height: '0.75rem', flexShrink: 0 }} />}
              />
            )}
            {permissionModeItems.length > 0 && (
              <ComposerModeSelect
                items={permissionModeItems}
                selectedId={selectedPermissionMode}
                onChange={onPermissionModeChange}
                disabled={disabled || !onPermissionModeChange}
                isFirst={permissionModeIsFirst}
                ariaLabel="Permission mode"
                placeholder="Permissions…"
                icon={
                  <ShieldCheck style={{ width: '0.75rem', height: '0.75rem', flexShrink: 0 }} />
                }
              />
            )}
            {configurationControls}
            {mcpServers.length > 0 && (
              <Popover.Root>
                <Popover.Trigger
                  className={styles.mcpTrigger}
                  data-failed={mcpFailureCount > 0 ? '' : undefined}
                  openOnHover
                  aria-label={`${mcpServers.length} session MCP ${
                    mcpServers.length === 1 ? 'server' : 'servers'
                  }${mcpFailureCount ? `, ${mcpFailureCount} startup ${mcpFailureCount === 1 ? 'failure' : 'failures'}` : ''}`}
                >
                  <McpIcon size={12} />
                  {mcpServers.length}
                </Popover.Trigger>
                <Popover.Content
                  align="start"
                  className={cx(styles.mcpPopoverContent, composerThemeScope)}
                  aria-label="Session MCP servers"
                  initialFocus={false}
                >
                  <div className={styles.mcpList}>
                    {mcpServers.map((server) => (
                      <div
                        key={`${server.transport}:${server.name}`}
                        className={styles.mcpRow}
                        data-failed={server.startupError ? '' : undefined}
                      >
                        <div className={styles.mcpNameGroup}>
                          <span className={styles.mcpName}>{server.name}</span>
                          {server.startupError && (
                            <Tooltip.Root>
                              <Tooltip.Trigger
                                render={<Button variant="ghost" size="xs" icon />}
                                aria-label={`${server.name} startup error`}
                              >
                                <Info className={styles.mcpInfoIcon} aria-hidden="true" />
                              </Tooltip.Trigger>
                              <Tooltip.Content role="tooltip" side="right" align="start">
                                <span className={styles.mcpErrorText}>{server.startupError}</span>
                              </Tooltip.Content>
                            </Tooltip.Root>
                          )}
                        </div>
                        {server.transport && (
                          <span
                            className={styles.mcpBadge}
                            data-failed={server.startupError ? '' : undefined}
                          >
                            {server.transport}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </Popover.Content>
              </Popover.Root>
            )}
          </div>

          <div className={styles.toolbarRight}>
            {contextUsage && contextUsage.size > 0 && (
              <ContextUsageIndicator usage={contextUsage} disabled={disabled} />
            )}
            {onAttach && !editingPrompt && (
              <Button
                variant="ghost"
                size="xs"
                icon
                onClick={onAttach}
                disabled={disabled}
                aria-label="Add attachment"
              >
                <Paperclip />
              </Button>
            )}

            {showSubmitButton && editingPrompt && isWorking && onStop && stopButton}
            {showSubmitButton ? (
              editingPrompt ? (
                <Button
                  variant="primary"
                  size="xs"
                  icon
                  className={styles.sendButtonRound}
                  disabled={!canSaveQueuedEdit}
                  onClick={() => void saveQueuedEdit(queuedEditorRef.current?.getText() ?? '')}
                  aria-label="Save queued prompt"
                  title="Save queued prompt"
                >
                  <Check />
                </Button>
              ) : isWorking && !canQueuePrompt ? (
                stopButton
              ) : (
                <Button
                  variant="primary"
                  size="xs"
                  icon
                  className={styles.sendButtonRound}
                  onClick={() => handleSubmit(editorRef.current?.getText() ?? '')}
                  disabled={disabled || (!isWorking && !canSubmit)}
                  aria-label={isWorking ? 'Queue message' : 'Send message'}
                >
                  <ArrowUp />
                </Button>
              )
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
