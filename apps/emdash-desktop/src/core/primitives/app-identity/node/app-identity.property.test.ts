/**
 * Property: every build variant has its own data directory and update channel, and the
 * stable build keeps the data directory every earlier release used.
 *
 * The domain is the finite set of build variants (dev × VITE_BUILD ∈ {stable, canary}), so
 * every variant is checked: the identity module reads `import.meta.env` at import time, so
 * each variant re-imports it with that env.
 *
 * Laws:
 *  - the user-data directory names of stable, canary and dev are pairwise distinct (two
 *    variants never share a database or settings);
 *  - the stable build's directory is `emdash`, the name `resolveDefaultUserDataPath` (used
 *    outside Electron, e.g. drizzle-kit) also uses;
 *  - canary builds update from `v1-canary`, every other build from `v1-stable`;
 *  - the Node-loadable `app-identity.canary.ts` agrees with the canary values of
 *    `app-identity.ts` for every constant both define.
 * The boot side (Electron's `userData` and `resolveDefaultUserDataPath`) is checked in
 * `src/main/bootstrap/boot/phases/apply-identity.test.ts`.
 *
 * Guards:
 *  - fc5b021f89 (#2425) dev, canary and stable builds all used the same `emdash` data
 *    directory, so variants overwrote each other's database and settings.
 * Not claimed here:
 *  - f960af88e6 (data directory followed the product name): its revert changes the boot code,
 *    which only `apply-identity.test.ts` exercises; this property stays green under it.
 *  - cd81fab99d (#1805, wrong update channel): that code is gone; the updater now reads its
 *    channel from the packaged app-update.yml, and `UPDATE_CHANNEL` only feeds log lines.
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import type * as IdentityModule from '../api/app-identity';

type Identity = typeof IdentityModule;

// `import.meta.env` is fixed when Vite compiles a module, so a build variant cannot be
// selected at test time by stubbing env. Instead the real module source is evaluated once
// per variant with that variant's `import.meta.env` (TypeScript-only syntax stripped).
const source = fs.readFileSync(new URL('../api/app-identity.ts', import.meta.url), 'utf8');

function load(dev: boolean, build: string | undefined): Identity {
  const js = source
    .replace(/^type .*$/m, '')
    .replace(/\(import\.meta as ImportMetaWithEnv\)/g, '__meta')
    .replace(/^export const (\w+)/gm, 'exports.$1');
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(js, { exports, __meta: { env: { DEV: dev, VITE_BUILD: build } } });
  return exports as Identity;
}

describe('app identity per build variant (exhaustive)', () => {
  it('separates data directories and channels and keeps the stable directory', async () => {
    const stable = load(false, undefined);
    const canary = load(false, 'canary');
    const dev = load(true, undefined);
    const devCanary = load(true, 'canary');

    const dirs = [stable, canary, dev].map((v) => v.USER_DATA_DIR_NAME);
    expect(new Set(dirs).size).toBe(3);
    expect(stable.USER_DATA_DIR_NAME).toBe('emdash');
    expect(devCanary.USER_DATA_DIR_NAME).not.toBe(stable.USER_DATA_DIR_NAME);
    expect(devCanary.USER_DATA_DIR_NAME).not.toBe(canary.USER_DATA_DIR_NAME);

    for (const v of [stable, dev]) expect(v.UPDATE_CHANNEL).toBe('v1-stable');
    for (const v of [canary, devCanary]) expect(v.UPDATE_CHANNEL).toBe('v1-canary');

    const canaryFile = (await import('../api/app-identity.canary')) as Record<string, unknown>;
    for (const [key, value] of Object.entries(canaryFile)) {
      if (key in canary)
        expect([key, (canary as Record<string, unknown>)[key]]).toEqual([key, value]);
    }
  });
});
