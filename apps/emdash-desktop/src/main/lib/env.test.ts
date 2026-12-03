import { afterEach, describe, expect, it, vi } from 'vitest';

const logError = vi.hoisted(() => vi.fn());
vi.mock('./logger', () => ({ log: { error: logError } }));

async function importEnv() {
  vi.resetModules();
  return (await import('./env')).env;
}

afterEach(() => {
  vi.unstubAllEnvs();
  logError.mockReset();
});

describe('env', () => {
  // 20cdd20e04: an invalid build variable threw at import and crashed main-process startup.
  it('logs and falls back instead of throwing on an invalid build variable', async () => {
    vi.stubEnv('VITE_BUILD', 'nightly');

    const env = await importEnv();

    expect(env.build).toEqual({});
    expect(logError).toHaveBeenCalledWith(
      '[env:build] Failed to parse environment variables',
      expect.anything()
    );
  });

  // 33ea535802: an empty PostHog key/host (unset CI secret) failed validation and
  // discarded the whole build section.
  it('accepts empty PostHog settings and keeps the rest of the build section', async () => {
    vi.stubEnv('VITE_POSTHOG_KEY', '');
    vi.stubEnv('VITE_POSTHOG_HOST', '');
    vi.stubEnv('VITE_BUILD', 'canary');

    const env = await importEnv();

    expect(env.build.VITE_BUILD).toBe('canary');
    expect(logError).not.toHaveBeenCalled();
  });
});
