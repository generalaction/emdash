import {
  imageAttachmentMimeTypeSchema,
  type ImageAttachmentMimeType,
} from '@emdash/core/runtimes/acp/api/client';
import type { AttachmentMimeType, AttachmentRef } from '@emdash/core/services/attachments/api';
import type { AcpAttachmentUploadInput } from './acp-chat-store';

const UNKNOWN_FILE_MIME_TYPE = 'application/octet-stream';
const attachmentMimeTypeByExtension: Record<string, ImageAttachmentMimeType> = {
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

export type AcpAttachmentUploader = {
  uploadAttachment(input: AcpAttachmentUploadInput): Promise<AttachmentRef | null>;
};

export type BrowserDroppedFile = Pick<File, 'name' | 'size' | 'stream' | 'type'>;

export function toAcpImageAttachmentMimeType(
  file: Pick<BrowserDroppedFile, 'name' | 'type'>
): ImageAttachmentMimeType | null {
  const declared = imageAttachmentMimeTypeSchema.safeParse(file.type.toLowerCase());
  if (declared.success) return declared.data;
  const extension = file.name.split('.').pop()?.toLowerCase();
  return extension ? (attachmentMimeTypeByExtension[extension] ?? null) : null;
}

export function shouldUseAcpImageAttachment(
  file: Pick<BrowserDroppedFile, 'name' | 'type'>
): boolean {
  return toAcpImageAttachmentMimeType(file) !== null;
}

export function droppedFileMimeType(file: Pick<BrowserDroppedFile, 'type'>): AttachmentMimeType {
  return file.type.trim().toLowerCase() || UNKNOWN_FILE_MIME_TYPE;
}

/** Snapshot Desktop-owned bytes into the ACP runtime on the target Host. */
export function uploadDroppedFile(
  uploader: AcpAttachmentUploader,
  file: BrowserDroppedFile,
  mimeType: AttachmentMimeType = droppedFileMimeType(file)
): Promise<AttachmentRef | null> {
  return uploader.uploadAttachment({
    source: file.stream(),
    size: file.size,
    mimeType,
    name: file.name || 'attachment',
  });
}
