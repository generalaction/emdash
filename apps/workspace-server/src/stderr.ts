import { redactAll } from '@emdash/shared/logger';

/**
 * Writes one line to stderr with secrets and PII redacted. A daemon's stderr is its log file, so
 * direct writes outside the logger go through the same redaction as logged lines.
 */
export function writeStderrLine(text: string): void {
  process.stderr.write(`${redactAll(text)}\n`);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
