import { Button } from '@react/primitives/button';
import { cx } from '@styles/utilities/cx';
import { ArrowUp, GripVertical, Pencil, Trash2 } from 'lucide-react';
import * as React from 'react';
import * as styles from './queued-prompts-band.css';

export type ComposerQueuedPrompt = {
  id: string;
  text: string;
  hasAttachments?: boolean;
};

export interface QueuedPromptsBandProps {
  prompts: ComposerQueuedPrompt[];
  onEdit: (prompt: ComposerQueuedPrompt) => void;
  editingPrompt?: ComposerQueuedPrompt | null;
  onDiscardEdit?: () => void;
  disabled?: boolean;
  savingEdit?: boolean;
  editFailed?: boolean;
  onDelete: (id: string) => void;
  onReorder: (ids: string[]) => void;
  onSendNow: (id: string) => void;
  connectToBandBelow?: boolean;
  className?: string;
}

export function QueuedPromptsBand({
  prompts,
  onEdit,
  editingPrompt,
  onDiscardEdit,
  disabled,
  savingEdit,
  editFailed,
  onDelete,
  onReorder,
  onSendNow,
  connectToBandBelow = false,
  className,
}: QueuedPromptsBandProps) {
  const [draggingId, setDraggingId] = React.useState<string | null>(null);
  const [dragOverId, setDragOverId] = React.useState<string | null>(null);
  const ids = prompts.map((prompt) => prompt.id);
  const editLeftQueue = editingPrompt && !ids.includes(editingPrompt.id);
  const rows = editLeftQueue ? [...prompts, editingPrompt] : prompts;

  const reorder = (fromId: string, toId: string) => {
    if (fromId === toId) return;
    const index = ids.indexOf(fromId);
    const nextIndex = ids.indexOf(toId);
    if (index < 0 || nextIndex < 0) return;
    const next = [...ids];
    const [moved] = next.splice(index, 1);
    next.splice(nextIndex, 0, moved);
    onReorder(next);
  };

  const handleDragStart = (event: React.DragEvent<HTMLButtonElement>, id: string) => {
    setDraggingId(id);
    setDragOverId(null);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', id);
  };

  const handleDragOver = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    if (!draggingId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDragOverId(id);
  };

  const handleDrop = (event: React.DragEvent<HTMLDivElement>, id: string) => {
    event.preventDefault();
    const draggedId = event.dataTransfer.getData('text/plain') || draggingId;
    if (draggedId) reorder(draggedId, id);
    setDraggingId(null);
    setDragOverId(null);
  };

  const handleDragEnd = () => {
    setDraggingId(null);
    setDragOverId(null);
  };

  if (rows.length === 0) return null;

  return (
    <div className={cx(styles.band, connectToBandBelow && styles.bandConnectedBelow, className)}>
      {prompts.length > 0 && (
        <div className={styles.header}>
          <span>
            <span className={styles.headerStrong}>Queued prompts</span> ({prompts.length})
          </span>
        </div>
      )}

      <div className={styles.list}>
        {rows.map((prompt, index) => {
          const isEditing = editingPrompt?.id === prompt.id;
          return (
            <div
              key={prompt.id}
              className={styles.row}
              data-dragging={draggingId === prompt.id || undefined}
              data-drag-over={dragOverId === prompt.id || undefined}
              onDragOver={(event) => handleDragOver(event, prompt.id)}
              onDragLeave={() =>
                setDragOverId((current) => (current === prompt.id ? null : current))
              }
              onDrop={(event) => handleDrop(event, prompt.id)}
            >
              <span className={styles.indexSlot}>
                <span className={styles.indexNumber}>
                  {isEditing && editLeftQueue ? null : index + 1}
                </span>
                {!isEditing && !disabled && (
                  <button
                    type="button"
                    className={styles.dragHandle}
                    draggable
                    aria-label={`Reorder queued prompt ${index + 1}`}
                    title="Drag to reorder"
                    onClick={(event) => event.stopPropagation()}
                    onDragStart={(event) => handleDragStart(event, prompt.id)}
                    onDragEnd={handleDragEnd}
                  >
                    <GripVertical className={styles.dragHandleIcon} aria-hidden />
                  </button>
                )}
              </span>

              {isEditing ? (
                <div className={styles.editStatus}>
                  <span role="status">
                    {editLeftQueue
                      ? 'Prompt left the queue'
                      : editFailed
                        ? 'Could not save changes'
                        : 'Editing in the composer'}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    disabled={savingEdit}
                    onClick={onDiscardEdit}
                    aria-label="Discard queued prompt changes"
                  >
                    Discard
                  </Button>
                </div>
              ) : (
                <span className={cx(styles.promptText, !prompt.text.trim() && styles.emptyText)}>
                  {prompt.text.trim() || 'Image-only prompt'}
                </span>
              )}

              {!isEditing && (
                <div className={styles.actions}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon
                    aria-label={`Edit queued prompt ${index + 1}`}
                    title="Edit queued prompt"
                    disabled={disabled || !!editingPrompt}
                    onClick={() => onEdit(prompt)}
                  >
                    <Pencil />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    icon
                    aria-label={`Send queued prompt ${index + 1} now`}
                    title="Send now - cancels the active turn"
                    disabled={disabled}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSendNow(prompt.id);
                    }}
                  >
                    <ArrowUp />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    tone="destructive"
                    size="xs"
                    icon
                    aria-label={`Delete queued prompt ${index + 1}`}
                    title="Delete queued prompt"
                    disabled={disabled}
                    onClick={(event) => {
                      event.stopPropagation();
                      onDelete(prompt.id);
                    }}
                  >
                    <Trash2 />
                  </Button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
