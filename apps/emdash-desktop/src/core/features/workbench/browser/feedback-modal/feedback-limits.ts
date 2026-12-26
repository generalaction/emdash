/** Limits of the feedback endpoint, checked here so that problems show up before an upload. */
const MAX_FILES = 5;
const MAX_CONTENT_CHARS = 10_000;
export const FEEDBACK_IMAGE_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

const MEBIBYTE = 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * MEBIBYTE;
const MAX_DIAGNOSTIC_LOG_BYTES = MEBIBYTE;
const MAX_TOTAL_BYTES = 8 * MEBIBYTE;

const TOO_MANY_FILES_MESSAGE = `You can attach up to ${MAX_FILES} files, including the diagnostic log.`;

function imageError(file: File): string | null {
  if (!FEEDBACK_IMAGE_TYPES.includes(file.type)) {
    return `"${file.name}" is not a supported image. Use PNG, JPEG, WebP or GIF.`;
  }
  if (file.size > MAX_IMAGE_BYTES) return `"${file.name}" is larger than the 5 MB image limit.`;
  return null;
}

/** Keeps the added files that can be sent; `error` says why any others were refused. */
export function selectFeedbackImages(
  files: File[],
  attachedCount: number,
  includeDiagnosticLog: boolean
): { accepted: File[]; error: string | null } {
  const errors = files.map(imageError);
  const valid = files.filter((_, index) => errors[index] === null);
  const free = Math.max(0, MAX_FILES - (includeDiagnosticLog ? 1 : 0) - attachedCount);
  const invalidError = errors.find((error) => error !== null) ?? null;
  return {
    accepted: valid.slice(0, free),
    error: invalidError ?? (valid.length > free ? TOO_MANY_FILES_MESSAGE : null),
  };
}

/** Checks everything that is about to be sent; returns what the user has to change, if anything. */
export function feedbackLimitError(
  content: string,
  images: File[],
  diagnosticLog: File | null
): string | null {
  // Form encoding sends every line break as CRLF, so each one counts as two characters.
  const contentLength = content.replace(/\r\n|\r|\n/g, '\r\n').length;
  if (contentLength > MAX_CONTENT_CHARS) {
    return `Your feedback is too long (${contentLength.toLocaleString('en-US')} of 10,000 characters). Shorten it and try again.`;
  }
  const files = diagnosticLog ? [...images, diagnosticLog] : images;
  if (files.length > MAX_FILES) {
    return `${TOO_MANY_FILES_MESSAGE} Remove some and try again.`;
  }
  for (const image of images) {
    const error = imageError(image);
    if (error) return error;
  }
  if (diagnosticLog && diagnosticLog.size > MAX_DIAGNOSTIC_LOG_BYTES) {
    return 'The diagnostic log is larger than 1 MB. Uncheck the option and try again.';
  }
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_TOTAL_BYTES) {
    return 'Attachments exceed the 8 MB total limit. Remove some and try again.';
  }
  return null;
}
