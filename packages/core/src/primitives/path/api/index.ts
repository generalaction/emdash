export type { PathError } from './errors';
export {
  absoluteBasename,
  absoluteDirname,
  absoluteEquals,
  absoluteRootEquals,
  containsAbsolute,
  formatAbsolute,
  isWindowsAbsolute,
  joinAbsolute,
  parseAbsolute,
  parseNativeAbsolute,
  relativeSegmentsFromAbsolute,
} from './absolute';
export type { FormatAbsoluteOptions, ParseAbsoluteOptions } from './absolute';
export {
  joinPortableRelativePath,
  parsePortableRelativePath,
  portableRelativePathBasename,
  portableRelativePathDirname,
  portableRelativePathParts,
  ROOT_RELATIVE_PATH,
} from './relative';
export { nativePathIdentityKey, pathIdentityKey, stableNativePathDisplay } from './identity';
export {
  comparisonKeyForAbsolutePath,
  createPathProfile,
  createPathSemantics,
  normalizeForProfile,
  normalizeUnicode,
  POSIX_PATH_PROFILE,
  WIN32_PATH_PROFILE,
} from './semantics';
export type { CreatePathSemanticsOptions, PathSemantics } from './semantics';
export {
  formatHostFileRef,
  hostFileRef,
  relativizeHostFileRef,
  resolveScopedPath,
  scopedPath,
} from './resource';
export { decodeResourceUri, encodeResourceUri } from './resource-uri';
export { resourceKeyFromFileRef } from './resource-key';
export {
  absolutePathInputSchema,
  drivePathRootSchema,
  hostAbsolutePathSchema,
  hostFileRefSchema,
  hostPathRootSchema,
  pathProfileSchema,
  portableRelativePathInputSchema,
  portableRelativePathSchema,
  posixPathRootSchema,
  resourceRefFromUriSchema,
  resultRefine,
  resultTransform,
  resourceUriSchema,
  scopedPathSchema,
  uncPathRootSchema,
} from './schemas';
export type {
  Brand,
  CaseSensitivity,
  DrivePathRoot,
  HostAbsolutePath,
  HostFileRef,
  HostPathRoot,
  PathProfile,
  PathStyle,
  PortableRelativePath,
  PosixPathRoot,
  ResourceKey,
  ResourceUri,
  ScopedPath,
  UncPathRoot,
  UnicodeNormalization,
} from './types';
