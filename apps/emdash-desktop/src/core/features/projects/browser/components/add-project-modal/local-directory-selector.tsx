import { DirectoryField as DirectoryFieldPrimitive } from '@emdash/ui/react/primitives';
import { useOpenModal } from '@core/manifests/browser/modal-api';
import { getHostClient } from '@core/primitives/desktop-host/browser/host-client';
import { type Strategy } from './add-project-modal';
import { type ProjectDirectoryPickerClient } from './project-directory-picker';

interface DirectoryFieldProps {
  strategy: Strategy;
  connectionId?: string;
  path?: string;
  getProjectsClient(): Promise<ProjectDirectoryPickerClient>;
  onPathChange: (path: string) => void;
  ensureDefaultRoot?: boolean;
}

export function DirectoryField({
  strategy,
  connectionId,
  onPathChange,
  path = '',
  getProjectsClient,
  ensureDefaultRoot = false,
}: DirectoryFieldProps) {
  const openDirectorySelectorModal = useOpenModal('directorySelectorModal');
  const disabled = strategy === 'ssh' && !connectionId;

  const handleChooseDirectory = async () => {
    if (strategy === 'ssh') {
      if (!connectionId) return;
      const outcome = await openDirectorySelectorModal({
        connectionId,
        initialPath: path || undefined,
        ensureDefaultRoot,
        getProjectsClient,
      });
      if (outcome.success) onPathChange(outcome.data.path);
      return;
    }

    const result = await (
      await getHostClient()
    ).openSelectDirectoryDialog({
      title: 'Select a local project',
      message: 'Select a project directory to open',
    });
    if (result) {
      onPathChange(result);
    }
  };

  return (
    <DirectoryFieldPrimitive
      path={path}
      placeholder="Select a directory"
      disabled={disabled}
      onClick={() => void handleChooseDirectory()}
    />
  );
}
