import { z } from 'zod';
import {
  hostAbsolutePathSchema,
  pathProfileSchema,
  portableRelativePathSchema,
} from '#primitives/path/api';
import { listingEntryKindSchema, symlinkTargetKindSchema } from '#runtimes/files/api/listing/state';

export const homeDirectoryResultSchema = z.object({
  path: hostAbsolutePathSchema,
  profile: pathProfileSchema.optional(),
});

export const rootKeySchema = z.object({ root: hostAbsolutePathSchema });
export const pathKeySchema = rootKeySchema.extend({ relative: portableRelativePathSchema });
// `fs` endpoints and the `content` live model are keyed by a bare
// host-absolute path (spec §3.4); workspace/root resolution happens at the
// desktop edge.
export const absolutePathKeySchema = z.object({ path: hostAbsolutePathSchema });
// Two-endpoint mutations (`rename`/`move`/`copy`) address source and target as
// absolute paths; rename and move stay distinct verbs taking a target identity.
export const fromToKeySchema = z.object({
  from: hostAbsolutePathSchema,
  to: hostAbsolutePathSchema,
});
// A folder listing is addressed by its workspace root and the folder's path in
// it. Every consumer of the same folder shares one listing on the host.
export const listingKeySchema = rootKeySchema.extend({ path: portableRelativePathSchema });
export const contentKeySchema = absolutePathKeySchema;

/** One child of a one-shot directory listing, with the metadata a folder browser shows. */
export const directoryEntrySchema = z.object({
  name: z.string(),
  kind: listingEntryKindSchema,
  symlinkTargetKind: symlinkTargetKindSchema.optional(),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  /** A folder (or folder link) that directly contains a `.git` entry. */
  isRepository: z.boolean(),
});
export const directoryListResultSchema = z.object({ entries: z.array(directoryEntrySchema) });

export const fileStatSchema = z.object({
  path: portableRelativePathSchema,
  type: z.enum(['file', 'directory']),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number(),
  ctimeMs: z.number(),
  mode: z.number().int(),
});

export const readFileOptionsSchema = z.object({
  maxBytes: z.number().int().nonnegative().optional(),
});

export const readFileKeySchema = absolutePathKeySchema.extend({
  options: readFileOptionsSchema.optional(),
});

export const readTextResultSchema = z.object({
  content: z.string(),
  truncated: z.boolean(),
  totalSize: z.number().int().nonnegative(),
  /**
   * The file's content ETag, which a conditional write accepts: present only when the
   * whole text file was read. A truncated or binary read hashes nothing it does not
   * return, so it carries none; a caller that needs one asks `fs.contentEtag`. Optional
   * since protocol 12.4; older hosts always send one.
   */
  etag: z.string().optional(),
  /**
   * Set when the file is binary (a NUL in its first 8 KiB): `content` is empty. Added in
   * protocol 12.4; older hosts return binary bytes decoded as UTF-8 instead.
   */
  binary: z.boolean().optional(),
});

/** The content ETag of a whole file, as a conditional write (`precondition.etag`) checks it. */
export const contentEtagResultSchema = z.object({
  etag: z.string(),
  totalSize: z.number().int().nonnegative(),
});

export const readBytesMetaSchema = z.object({
  name: z.string(),
  mimeType: z.string(),
  size: z.number().nonnegative().optional(),
  lastModified: z.number().optional(),
  truncated: z.boolean(),
  totalSize: z.number().int().nonnegative(),
  etag: z.string(),
});

export const fileEnumerationOptionsSchema = z.object({
  includeSymlinkFiles: z.boolean().optional(),
});

export const pathBatchSchema = z.object({ paths: z.array(portableRelativePathSchema) });
export const pathListSchema = z.object({ paths: z.array(portableRelativePathSchema) });

export const writePreconditionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('etag'), etag: z.string().min(1) }),
  z.object({ kind: z.literal('overwrite') }),
]);

export const writeContentInputSchema = z.object({
  content: z.string(),
  precondition: writePreconditionSchema,
});

export const uploadFileInputSchema = absolutePathKeySchema.extend({
  overwrite: z.boolean().optional(),
});

export const uploadFileResultSchema = z.object({
  bytesWritten: z.number().int().nonnegative(),
});

export const createFileInputSchema = absolutePathKeySchema;
export const createDirectoryInputSchema = absolutePathKeySchema;
export const deleteInputSchema = absolutePathKeySchema.extend({
  recursive: z.boolean().optional(),
});
export const writeFileInputSchema = absolutePathKeySchema.extend({
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  precondition: writePreconditionSchema,
});

export type RootKey = z.infer<typeof rootKeySchema>;
export type HomeDirectoryResult = z.infer<typeof homeDirectoryResultSchema>;
export type PathKey = z.infer<typeof pathKeySchema>;
export type AbsolutePathKey = z.infer<typeof absolutePathKeySchema>;
export type FromToKey = z.infer<typeof fromToKeySchema>;
export type ReadFileKey = z.infer<typeof readFileKeySchema>;
export type ListingKey = z.infer<typeof listingKeySchema>;
export type DirectoryEntry = z.infer<typeof directoryEntrySchema>;
export type DirectoryListResult = z.infer<typeof directoryListResultSchema>;
export type ContentKey = z.infer<typeof contentKeySchema>;
export type FileStat = z.infer<typeof fileStatSchema>;
export type ReadFileOptions = z.infer<typeof readFileOptionsSchema>;
export type ReadTextResult = z.infer<typeof readTextResultSchema>;
export type ContentEtagResult = z.infer<typeof contentEtagResultSchema>;
export type ReadBytesMeta = z.infer<typeof readBytesMetaSchema>;
export type FileEnumerationOptions = z.infer<typeof fileEnumerationOptionsSchema>;
export type PathBatch = z.infer<typeof pathBatchSchema>;
export type PathList = z.infer<typeof pathListSchema>;
export type WritePrecondition = z.infer<typeof writePreconditionSchema>;
export type WriteContentInput = z.infer<typeof writeContentInputSchema>;
export type UploadFileInput = z.infer<typeof uploadFileInputSchema>;
export type UploadFileResult = z.infer<typeof uploadFileResultSchema>;
export type CreateFileInput = z.infer<typeof createFileInputSchema>;
export type CreateDirectoryInput = z.infer<typeof createDirectoryInputSchema>;
export type DeleteInput = z.infer<typeof deleteInputSchema>;
export type WriteFileInput = z.infer<typeof writeFileInputSchema>;
