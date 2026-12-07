import { toast } from '@emdash/ui/react/primitives';

export type PtyInputRefusalReason = 'size' | 'age' | 'gap' | 'unavailable';

export function notifyPtyInputRefused(
  reason: PtyInputRefusalReason,
  limits: { maxChars: number; maxAgeMs: number }
): void {
  toast.warning('Some typed input was not sent', {
    description:
      reason === 'size'
        ? `The terminal was not ready yet, and input past ${limits.maxChars.toLocaleString('en-US')} characters is not kept. Type it again once it is ready.`
        : reason === 'age'
          ? `The terminal was not ready within ${limits.maxAgeMs / 1000} s, so what was typed meanwhile was discarded.`
          : reason === 'gap'
            ? 'The connection dropped before the terminal was ready, so what was typed meanwhile was discarded. Pause briefly, then retype the whole line once it is ready.'
            : 'Input typed while the session was unavailable was discarded. Pause briefly, then retype the whole line once it is ready.',
  });
}
