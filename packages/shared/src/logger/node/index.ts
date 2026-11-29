/**
 * Node-only logger surface: process logging bootstrap, the pino-backed Logger,
 * the file transport, and the AsyncLocalStorage log context.
 * Import from '@emdash/shared/logger/node' in Node deployments only.
 */

import pinoLib from 'pino';
import { setRootLogger } from '../context';
import { installAsyncLogContext } from '../context-node';
import { createPinoLogger } from '../pino';
import type { LogFields, Logger } from '../types';

export { installAsyncLogContext } from '../context-node';
export { createPinoLogger, type PinoLoggerOptions } from '../pino';
export {
  createFileTransport,
  trimToLineBoundary,
  type FileTransport,
  type FileTransportOptions,
} from '../transport';

export type InitProcessLoggingOptions = {
  name: string;
  env?: NodeJS.ProcessEnv;
  bindings?: LogFields;
  destination?: pinoLib.DestinationStream;
  debugFlag?: boolean;
  /**
   * String redaction applied to each serialized line before it reaches the destination, for
   * processes whose log lines are written out directly instead of through the redacting file
   * transport (for example a daemon whose stderr is a log file).
   */
  redact?: (line: string) => string;
};

export function initProcessLogging(options: InitProcessLoggingOptions): Logger {
  const env = options.env ?? process.env;
  const logger = createPinoLogger({
    envLevel: env.EMDASH_LOG_LEVEL ?? env.LOG_LEVEL,
    debugFlag: options.debugFlag,
    bindings: {
      proc: options.name,
      pid: process.pid,
      ...options.bindings,
    },
    destination: withRedaction(options.destination ?? pinoLib.destination(2), options.redact),
  });

  installAsyncLogContext();
  setRootLogger(logger);
  return logger;
}

function withRedaction(
  destination: pinoLib.DestinationStream,
  redact: ((line: string) => string) | undefined
): pinoLib.DestinationStream {
  if (!redact) return destination;
  return { write: (line: string) => destination.write(redact(line)) };
}
