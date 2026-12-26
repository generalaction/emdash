import { ExternalLink } from 'lucide-react';
import { EMDASH_ISSUES_NEW_URL } from '@core/primitives/urls/api/urls';

export function GitHubIssueLink() {
  return (
    <a
      href={EMDASH_ISSUES_NEW_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
    >
      <span>Open GitHub Issue instead</span>
      <ExternalLink className="size-3" aria-hidden="true" />
    </a>
  );
}
