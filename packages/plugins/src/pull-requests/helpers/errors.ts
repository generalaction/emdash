import { hasKnownNetworkErrorCode } from '../../integrations/helpers/hosted-instance';

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

export function isNetworkError(error: unknown): boolean {
  return hasKnownNetworkErrorCode(error);
}
