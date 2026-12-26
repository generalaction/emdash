import { useCallback, useRef, useState } from 'react';
import { resolveDroppedFile } from '@core/features/terminals/api/browser/pty/terminal-image-injection';
import { formatTerminalImagePaths } from '@core/features/terminals/api/browser/pty/terminal-image-paths';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';
import { hasDraggedFiles } from '@core/primitives/drag-files/browser/drag-files';
import { log } from '@core/primitives/logging/browser/logger';

/**
 * Drag-and-drop file support for prompt textareas: dropping OS files appends
 * their paths (escaped like terminal drops) to the prompt via `onDropText`.
 */
export function usePromptFileDrop({
  disableLocalFiles = false,
  onDropText,
}: {
  /** Reject OS file drops, e.g. for SSH projects where local paths would not exist remotely. */
  disableLocalFiles?: boolean;
  onDropText: (text: string) => void;
}) {
  const [isDragOver, setIsDragOver] = useState(false);
  const dragCounter = useRef(0);

  const accepts = useCallback(
    (dataTransfer: DataTransfer) => !disableLocalFiles && hasDraggedFiles(dataTransfer),
    [disableLocalFiles]
  );

  const onDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!accepts(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    [accepts]
  );

  const onDragEnter = useCallback(
    (e: React.DragEvent) => {
      if (!accepts(e.dataTransfer)) return;
      e.preventDefault();
      dragCounter.current++;
      setIsDragOver(true);
    },
    [accepts]
  );

  const onDragLeave = useCallback(
    (e: React.DragEvent) => {
      if (!accepts(e.dataTransfer)) return;
      e.preventDefault();
      dragCounter.current--;
      if (dragCounter.current <= 0) {
        dragCounter.current = 0;
        setIsDragOver(false);
      }
    },
    [accepts]
  );

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (!accepts(e.dataTransfer)) return;
      e.preventDefault();
      dragCounter.current = 0;
      setIsDragOver(false);

      const files = Array.from(e.dataTransfer.files);
      if (files.length === 0) return;

      void (async () => {
        try {
          const platform = await (await getHostClient()).getPlatform();
          const resolved = await Promise.all(files.map((file) => resolveDroppedFile(file)));
          const paths = resolved.filter((path): path is string => Boolean(path));
          if (paths.length === 0) return;
          onDropText(formatTerminalImagePaths(paths, platform));
        } catch (error) {
          log.warn('Prompt file drop failed', { error });
        }
      })();
    },
    [accepts, onDropText]
  );

  return { isDragOver, dropHandlers: { onDragOver, onDragEnter, onDragLeave, onDrop } };
}
