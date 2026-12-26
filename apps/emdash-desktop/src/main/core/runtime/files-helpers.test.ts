import { ok } from '@emdash/shared';
import { describe, expect, it } from 'vitest';
import { nativePathFromHost } from '@core/primitives/desktop-runtime/api';
import { ensureAbsoluteDir } from './files-helpers';

describe('absolute directory creation', () => {
  it.each([
    {
      label: 'drive',
      root: 'C:\\repo',
      target: 'C:\\repo\\worktrees\\task',
      expected: ['C:\\repo', 'C:\\repo\\worktrees', 'C:\\repo\\worktrees\\task'],
    },
    {
      label: 'UNC',
      root: '\\\\server\\share\\repo',
      target: '\\\\server\\share\\repo\\worktrees\\task',
      expected: [
        '\\\\server\\share\\repo',
        '\\\\server\\share\\repo\\worktrees',
        '\\\\server\\share\\repo\\worktrees\\task',
      ],
    },
  ])(
    'uses the target $label root without desktop normalization',
    async ({ root, target, expected }) => {
      const created: string[] = [];
      const client = {
        fs: {
          exists: async () => ok({ exists: false }),
          createDirectory: async ({
            path: directory,
          }: {
            path: Parameters<typeof nativePathFromHost>[0];
          }) => {
            created.push(nativePathFromHost(directory));
            return ok();
          },
        },
      } as never;

      const result = await ensureAbsoluteDir(async () => client, root, target);

      expect(result).toEqual(ok());
      expect(created).toEqual(expected);
    }
  );
});
