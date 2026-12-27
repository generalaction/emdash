import path from 'node:path';
import {
  parseAbsolute,
  type HostAbsolutePath,
  type PortableRelativePath,
} from '#primitives/path/api';
import { parseGitFilePath } from '#runtimes/git/api';
import type { CheckoutIdentity } from '#runtimes/git/node/allocation/identity';

/** Accepts fixtures such as `/repo` on Windows too, where they get the current drive. */
export function hostPath(input: string): HostAbsolutePath {
  const parsed = parseAbsolute(path.resolve(input), {
    profile: {
      style: path.sep === '\\' ? 'win32' : 'posix',
      unicodeNormalization: 'preserve',
    },
  });
  if (!parsed.success) throw new Error(parsed.error.message);
  return parsed.data;
}

export function gitPath(input: string): PortableRelativePath {
  const parsed = parseGitFilePath(input);
  if (!parsed.success || !parsed.data) throw new Error(`Invalid Git path: ${input}`);
  return parsed.data;
}

export function checkoutIdentity(root: string): CheckoutIdentity {
  const gitDir = path.join(root, '.git');
  return {
    repositoryId: gitDir,
    objectStoreId: path.join(gitDir, 'objects'),
    checkoutId: JSON.stringify([root, gitDir]),
    checkoutRoot: root,
    gitDir,
    gitCommonDir: gitDir,
    objectStoreDir: path.join(gitDir, 'objects'),
  } as CheckoutIdentity;
}
