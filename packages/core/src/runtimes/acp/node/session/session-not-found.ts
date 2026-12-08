/** Only a missing resource that identifies this session is evidence that it is gone. */
export function isSessionNotFound(
  error: unknown,
  sessionId: string,
  providerCheck?: (error: unknown, sessionId: string) => boolean
): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error);
    if (providerCheck?.(error, sessionId)) return true;
    const data = 'data' in error ? error.data : undefined;
    // ACP "resource not found" names the session as `sessionId` (SDK 2.x adapters) or as
    // the resource `uri` (older adapters).
    if (
      'code' in error &&
      error.code === -32002 &&
      data &&
      typeof data === 'object' &&
      (('sessionId' in data && data.sessionId === sessionId) ||
        ('uri' in data && data.uri === sessionId))
    )
      return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}
