import { Alert, Button } from '@emdash/ui/react/primitives';
import { observer } from 'mobx-react-lite';
import {
  getProjectSettingsStore,
  getProjectViewStore,
} from '@core/features/projects/api/browser/stores/project-selectors';
import { projectViewDef } from '@core/features/projects/contributions/views';
import { useNavigate } from '@core/primitives/navigation/browser/navigation-hooks';

/** Shown for as long as the repository's `.emdash.json` commands are being skipped. */
export const TeamConfigNotice = observer(function TeamConfigNotice({
  projectId,
}: {
  projectId: string;
}) {
  const { navigate } = useNavigate();
  const block = getProjectSettingsStore(projectId)?.teamConfigBlock;
  if (!block) return null;

  return (
    <Alert.Root status="warning" data-team-config-notice={block}>
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-xs">
          {block === 'approval-required'
            ? 'Commands from this repository’s .emdash.json are being skipped until you approve them.'
            : 'This repository’s .emdash.json defines commands. Update this machine’s workspace server to review and run them.'}
        </p>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => {
            getProjectViewStore(projectId)?.setProjectView('settings');
            navigate(projectViewDef({ projectId }));
          }}
        >
          {block === 'approval-required' ? 'Review commands' : 'Open settings'}
        </Button>
      </div>
    </Alert.Root>
  );
});
