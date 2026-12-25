import type { Result } from '@emdash/shared';
import { toast } from '@emdash/ui/react/primitives';
import { formatErrorType } from '@core/features/tasks/api/browser/utils';

/**
 * Runs a git action and shows `failure` with the reason when it returns an error or its call
 * rejects, as it does when the host drops or the call times out. Resolves to whether it succeeded.
 */
export async function runGitAction(
  action: () => Promise<Result<unknown, unknown>>,
  failure: string
): Promise<boolean> {
  let reason: string;
  try {
    const result = await action();
    if (result.success) return true;
    reason = formatErrorType(result.error);
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  toast.error(`${failure}: ${reason}`);
  return false;
}
