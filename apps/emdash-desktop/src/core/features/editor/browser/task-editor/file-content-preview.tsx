import { observer } from 'mobx-react-lite';
import type { FileTabResource } from '@core/features/editor/api/browser/task-editor/stores/file-tab-resource';
import { FILE_CONTENT_TYPES } from './file-content-types';

interface FileContentPreviewProps {
  tab: FileTabResource;
}

/**
 * Renders the preview for a file tab by routing on tab.fileKind via FILE_CONTENT_TYPES.
 *
 * Mounted by FileContent only while showPreview is true: its absolute inset-0 wrapper would
 * otherwise cover Monaco and block pointer events in source mode.
 */
export const FileContentPreview = observer(function FileContentPreview({
  tab,
}: FileContentPreviewProps) {
  const def = FILE_CONTENT_TYPES[tab.fileKind];
  if (!def.Preview) return null;
  const { Preview } = def;
  return <Preview tab={tab} />;
});
