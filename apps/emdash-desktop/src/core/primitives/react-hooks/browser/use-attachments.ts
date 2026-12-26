import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

type Attachment = {
  id: string;
  file: File;
  previewUrl: string;
};

type UseAttachmentsOptions = {
  /**
   * Picks which of the added files to attach. It receives every picked, pasted or dropped file;
   * without it, paste and drop silently ignore files that are not images.
   */
  selectFiles?: (files: File[], attachedCount: number) => File[];
};

export function useAttachments({ selectFiles }: UseAttachmentsOptions = {}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const attachmentsRef = useRef<Attachment[]>([]);
  const nextAttachmentIdRef = useRef(0);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const dragCounterRef = useRef(0);

  const addFiles = useCallback(
    (added: File[]) => {
      if (added.length === 0) return;
      const files = selectFiles ? selectFiles(added, attachmentsRef.current.length) : added;
      if (files.length === 0) return;

      const nextAttachments = [...attachmentsRef.current];
      for (const file of files) {
        const attachment = {
          id: `${file.name}-${file.lastModified}-${nextAttachmentIdRef.current++}`,
          file,
          previewUrl: URL.createObjectURL(file),
        };
        nextAttachments.push(attachment);
        attachmentsRef.current = nextAttachments;
      }
      setAttachments(nextAttachments);
    },
    [selectFiles]
  );

  const removeAttachment = useCallback((index: number) => {
    const removed = attachmentsRef.current[index];
    const nextAttachments = attachmentsRef.current.filter((_, i) => i !== index);
    attachmentsRef.current = nextAttachments;
    setAttachments(nextAttachments);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
  }, []);

  const openFilePicker = useCallback(() => {
    fileInputRef.current?.click();
  }, []);

  const handleFileInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      addFiles(Array.from(event.target.files ?? []));
      event.target.value = '';
    },
    [addFiles]
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;

      const files: File[] = [];
      for (const item of items) {
        if (selectFiles ? item.kind === 'file' : item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      addFiles(files);
    },
    [addFiles, selectFiles]
  );

  const handleDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      event.stopPropagation();
      dragCounterRef.current = 0;
      setIsDraggingOver(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      addFiles(selectFiles ? files : files.filter((file) => file.type.startsWith('image/')));
    },
    [addFiles, selectFiles]
  );

  const handleDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const handleDragEnter = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current += 1;
    if (dragCounterRef.current === 1) {
      setIsDraggingOver(true);
    }
  }, []);

  const handleDragLeave = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setIsDraggingOver(false);
    }
  }, []);

  const reset = useCallback(() => {
    attachmentsRef.current.forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
    attachmentsRef.current = [];
    setAttachments([]);
    dragCounterRef.current = 0;
    setIsDraggingOver(false);
  }, []);

  useEffect(() => {
    return () => {
      attachmentsRef.current.forEach((attachment) => URL.revokeObjectURL(attachment.previewUrl));
      attachmentsRef.current = [];
    };
  }, []);

  return {
    attachments,
    isDraggingOver,
    fileInputRef,
    removeAttachment,
    openFilePicker,
    handleFileInputChange,
    handlePaste,
    handleDrop,
    handleDragOver,
    handleDragEnter,
    handleDragLeave,
    reset,
  };
}
