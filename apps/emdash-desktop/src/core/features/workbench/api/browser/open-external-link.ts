import { toast } from '@emdash/ui/react/primitives';
import { getTaskComposition } from '@core/features/workbench/api/browser/task-composition-selectors';
import { openModal } from '@core/manifests/browser/modal-api';
import {
  copyTextToClipboard,
  getHostClient,
  openExternal,
} from '@core/primitives/desktop-host/browser/host-client';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';
import { modalStore } from '@core/primitives/modals/react/modal-store';
import { getNavigation } from '@core/primitives/navigation/browser/navigation-selectors';
import { normalizeExternalHttpUrl } from './external-url';

const HTTP_URL_PATTERN = /^https?:\/\//i;
const MAILTO_URL_PATTERN = /^mailto:/i;
const FILE_URL_PATTERN = /^file:/i;

/** Returns a function that closes this confirmation if it is still open. */
export function confirmOpenExternalLink(
  url: string,
  onError?: (error: unknown) => void
): () => void {
  const normalizedUrl = normalizeExternalHttpUrl(url);

  if (MAILTO_URL_PATTERN.test(normalizedUrl)) {
    void Promise.resolve(openExternal(normalizedUrl)).catch((error) => onError?.(error));
    return () => {};
  }

  if (FILE_URL_PATTERN.test(normalizedUrl)) {
    void openLocalFileUrl(normalizedUrl, onError);
    return () => {};
  }

  if (!HTTP_URL_PATTERN.test(normalizedUrl)) {
    return () => {};
  }

  const taskView = getActiveTaskView();

  const opened = openModal('confirmExternalLinkModal', {
    url: normalizedUrl,
    canOpenInEmdashBrowser: taskView !== undefined,
    onCopy: () => copyExternalLink(normalizedUrl),
  });
  // `open` pushes the entry synchronously, so the new confirmation is the top entry.
  const key = modalStore.topEntry?.key;
  void opened.then((outcome) => {
    if (!outcome.success) return;
    if (outcome.data === 'emdash-browser') {
      taskView?.paneLayout.open('browser', { initialUrl: normalizedUrl });
      taskView?.setFocusedRegion('main');
      return;
    }
    void openExternal(normalizedUrl).catch((error) => {
      onError?.(error);
    });
  });
  return () => {
    if (key !== undefined) modalStore.dismissEntry(key, 'passive');
  };
}

async function openLocalFileUrl(url: string, onError?: (error: unknown) => void): Promise<void> {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost')) {
      return;
    }
    const path = decodeURIComponent(parsed.pathname);
    if (!path) return;
    const result = await (await getHostClient()).openPath({ ref: hostFileRefFromNativePath(path) });
    if (!result.success) onError?.(new Error(result.error));
  } catch (error) {
    onError?.(error);
  }
}

async function copyExternalLink(url: string): Promise<boolean> {
  try {
    const result = await copyTextToClipboard(url);
    if (!result.success) {
      showCopyFailure();
      return false;
    }
    toast('Link copied');
    return true;
  } catch {
    showCopyFailure();
    return false;
  }
}

function showCopyFailure(): void {
  toast.error('Copy failed', { description: 'The link could not be copied to the clipboard.' });
}

function getActiveTaskView() {
  const ref = getNavigation().currentRef;
  if (ref.viewId !== 'task') return undefined;
  const { projectId, taskId } = ref.params as {
    projectId?: string;
    taskId?: string;
  };
  if (!projectId || !taskId) return undefined;
  return getTaskComposition(projectId, taskId);
}
