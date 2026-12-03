/**
 * Property: on every platform, an installed CLI identifies at most one "Open in" app — no
 * two apps share a check command or an mdfind query — so detecting one app never makes a
 * different app appear installed.
 *
 * The catalog is finite (3 platforms × every app), so the law is checked by exhaustive
 * enumeration rather than sampling: a sampled version (fc.constantFrom over the triples) did
 * NOT catch the reverted fix at 100 runs, the enumeration always does.
 *
 * Guards:
 *  - 60012bc729 (#1989) Android Studio Canary checked `studio`/`studio64`, the stable
 *    Android Studio's commands, so installing one showed both as available on Win32/Linux.
 *    Catalog half only; the fix's other half (a 30 s timeout on the macOS `mdfind` check) is
 *    not tested here.
 */
import { describe, it } from 'vitest';
import { OPEN_IN_APP_IDS, OPEN_IN_APPS, type PlatformKey } from './open-in-apps';

const platforms: PlatformKey[] = ['darwin', 'win32', 'linux'];

function detectionKeys(appId: (typeof OPEN_IN_APP_IDS)[number], platform: PlatformKey): string[] {
  const config = OPEN_IN_APPS[appId].platforms[platform];
  if (!config) return [];
  return [
    ...(config.checkCommands ?? []).map((command) => `check:${command}`),
    ...(config.mdfindQuery ? [`mdfind:${config.mdfindQuery}`] : []),
  ];
}

describe('open-in apps catalog (property)', () => {
  it('exhaustively: every pair on every platform', () => {
    for (const platform of platforms) {
      const seen = new Map<string, string>();
      for (const id of OPEN_IN_APP_IDS) {
        for (const key of detectionKeys(id, platform)) {
          const other = seen.get(key);
          if (other && other !== id)
            throw new Error(`${platform}: ${other} and ${id} share ${key}`);
          seen.set(key, id);
        }
      }
    }
  });
});
