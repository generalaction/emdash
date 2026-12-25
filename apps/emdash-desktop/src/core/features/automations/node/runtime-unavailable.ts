export function runtimeUnavailable(error: unknown): {
  type: 'runtime-unavailable';
  message: string;
} {
  return {
    type: 'runtime-unavailable',
    message:
      typeof error === 'object' && error !== null && 'message' in error
        ? String(error.message)
        : String(error),
  };
}
