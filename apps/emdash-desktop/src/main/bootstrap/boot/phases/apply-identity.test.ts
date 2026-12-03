// Guards, for the boot side of the app identity (see app-identity.property.test.ts):
//  - fc5b021f89 (#2425) every build variant used the same `emdash` data directory: boot must
//    point Electron's `userData` at `<appData>/<USER_DATA_DIR_NAME>` of the running variant;
//  - f960af88e6 the data directory followed the product name: boot sets `userData` explicitly,
//    and `resolveDefaultUserDataPath` (drizzle-kit, outside Electron) ends in `emdash` on every
//    platform.
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { USER_DATA_DIR_NAME } from '@core/primitives/app-identity/api/app-identity';
import { loadAppConfig } from '@main/bootstrap/core/config';
import { resolveDefaultUserDataPath } from '@main/db/default-path';
import { applyIdentity } from './apply-identity';

const electronApp = vi.hoisted(() => ({
  setName: vi.fn(),
  setPath: vi.fn(),
  getPath: (name: string) => `/app-data-root/${name}`,
}));
vi.mock('electron', () => ({ app: electronApp }));

it('points userData at the variant directory under appData', () => {
  applyIdentity(loadAppConfig({}));
  expect(electronApp.setPath).toHaveBeenCalledWith(
    'userData',
    join('/app-data-root/appData', USER_DATA_DIR_NAME)
  );
});

it.each(['darwin', 'win32', 'linux'] as const)(
  '%s: the default userData path outside Electron ends in `emdash`',
  (platform) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      expect(basename(resolveDefaultUserDataPath())).toBe('emdash');
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  }
);
