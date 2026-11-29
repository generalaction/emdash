import { Button } from '@emdash/ui/react/primitives';

/** Inline load failure for a PR entry list, with a retry. */
export function ListLoadError({
  message,
  onRetry,
  isRetrying,
}: {
  message: string;
  onRetry: () => void;
  isRetrying: boolean;
}) {
  return (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 px-6 py-2 text-xs text-foreground-passive"
    >
      <span className="min-w-0 flex-1 break-words">{message}</span>
      <Button variant="ghost" size="xs" type="button" onClick={onRetry} disabled={isRetrying}>
        {isRetrying ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  );
}
