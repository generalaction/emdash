import { parseRepositoryRef } from '@emdash/core/primitives/repository/api';
import type { PullRequest } from '@emdash/plugins/pull-requests/schemas';
import { IntegrationIcon } from '@core/features/integrations/contributions/browser/integration-icon';
import { PrRow, PrSelector } from '@core/features/tasks/browser/components/pr-selector/pr-selector';

interface PrComboboxFieldProps {
  value: PullRequest | null;
  onValueChange: (pr: PullRequest | null) => void;
  projectId?: string;
  repositoryUrl?: string;
  provider?: string;
}

export function PrComboboxField({
  value,
  onValueChange,
  projectId,
  repositoryUrl,
  provider = 'github',
}: PrComboboxFieldProps) {
  const repoRef = repositoryUrl ? parseRepositoryRef(repositoryUrl) : null;

  return (
    <PrSelector
      provider={provider}
      value={value}
      onValueChange={onValueChange}
      projectId={projectId}
      repositoryUrl={repositoryUrl}
      renderSelectedValue={(pr) => (
        <div className="flex h-14 w-full items-center justify-between gap-2 p-2 text-sm hover:bg-background-1 data-popup-open:bg-background-1">
          <PrRow pr={pr} />
        </div>
      )}
      renderPlaceholder={() => (
        <div className="h-14 w-full">
          <span className="flex h-full w-full items-center justify-center gap-2 p-2 text-sm text-foreground-passive transition-colors hover:bg-background-2">
            {repoRef ? (
              <span className="flex h-8 items-center gap-1 text-foreground-passive">
                Select {provider === 'gitlab' ? 'an MR' : 'a PR'} from
                <IntegrationIcon provider={provider} size={14} className="opacity-40" />
                <span>{repoRef.nameWithOwner}</span>
              </span>
            ) : null}
          </span>
        </div>
      )}
    />
  );
}
