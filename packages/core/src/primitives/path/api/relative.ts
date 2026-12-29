import { err, ok, type Result } from '@emdash/shared';
import { invalidPath, type PathError } from './errors';
import { normalizeSegmentStack, splitPosixInput } from './segments';
import type { PortableRelativePath } from './types';

export const ROOT_RELATIVE_PATH = '' as PortableRelativePath;

export type ParsePortableRelativePathOptions = {
  /** Reads two leading backslashes as part of a file name instead of as a UNC prefix. */
  allowLeadingBackslashes?: boolean;
};

export function parsePortableRelativePath(
  input: string,
  options: ParsePortableRelativePathOptions = {}
): Result<PortableRelativePath, PathError> {
  if (input.includes('\0')) return err(invalidPath(input, 'Path contains a null byte'));
  if (hasRootPrefix(input, options)) return err(invalidPath(input, 'Path must be relative'));

  const segments = normalizeSegmentStack(splitPosixInput(input), input, {
    normalization: 'preserve',
    allowBackslash: true,
  });
  if (!segments.success) return segments;
  const normalized = segments.data.join('/');
  // Resolving `./` or `a/../` can move a drive or UNC prefix to the front.
  if (hasRootPrefix(normalized, options)) return err(invalidPath(input, 'Path must be relative'));
  return ok(normalized as PortableRelativePath);
}

function hasRootPrefix(path: string, options: ParsePortableRelativePathOptions): boolean {
  if (path.startsWith('/') || /^[A-Za-z]:[/\\]/u.test(path)) return true;
  return !options.allowLeadingBackslashes && path.startsWith('\\\\');
}

export function joinPortableRelativePath(
  base: PortableRelativePath,
  ...segments: string[]
): Result<PortableRelativePath, PathError> {
  const suffix = segments.filter(Boolean).join('/');
  const joined = base && suffix ? `${base}/${suffix}` : base || suffix;
  return parsePortableRelativePath(joined);
}

export function portableRelativePathParts(path: PortableRelativePath): readonly string[] {
  return path ? path.split('/') : [];
}

export function portableRelativePathBasename(path: PortableRelativePath): string {
  return portableRelativePathParts(path).at(-1) ?? '';
}

export function portableRelativePathDirname(
  path: PortableRelativePath
): PortableRelativePath | null {
  const parts = portableRelativePathParts(path);
  if (parts.length === 0) return null;
  if (parts.length === 1) return ROOT_RELATIVE_PATH;
  return parts.slice(0, -1).join('/') as PortableRelativePath;
}
