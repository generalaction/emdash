/**
 * Node-only pino-backed Logger implementation.
 * Reach it through '@emdash/shared/logger/node' — never from the renderer bundle.
 */

import pinoLib from 'pino';
import { resolveLogLevel } from '../level';
import { DEFAULT_REDACT_PATHS } from '../redact';
import { FIELDS_WITHHELD, redactFields } from '../redact-fields';
import type { LogFields, LogLevel, Logger } from '../types';

export interface PinoLoggerOptions {
  envLevel?: string;
  debugFlag?: boolean;
  bindings?: LogFields;
  /**
   * pino destination stream (e.g. from createFileTransport or pino.destination).
   * Omit to use pino's default stdout transport.
   */
  destination?: pinoLib.DestinationStream;
  /**
   * Additional field paths to redact via pino/fast-redact.
   * Merged with DEFAULT_REDACT_PATHS.
   */
  extraRedactPaths?: string[];
}

function prepareBindings(bindings: LogFields): LogFields {
  try {
    return redactFields(bindings) as LogFields;
  } catch {
    return { redaction: FIELDS_WITHHELD };
  }
}

export function createPinoLogger(opts: PinoLoggerOptions = {}): Logger {
  const level = resolveLogLevel({ envLevel: opts.envLevel, debugFlag: opts.debugFlag });

  const redactPaths = [...DEFAULT_REDACT_PATHS, ...(opts.extraRedactPaths ?? [])];

  const pinoOpts: pinoLib.LoggerOptions = {
    level,
    base: opts.bindings ? prepareBindings(opts.bindings) : {},
    timestamp: pinoLib.stdTimeFunctions.isoTime,
    redact: {
      paths: redactPaths,
      censor: '[REDACTED]',
    },
    formatters: {
      level: (label) => ({ level: label }),
    },
  };

  const pino = opts.destination ? pinoLib(pinoOpts, opts.destination) : pinoLib(pinoOpts);

  return wrapPino(pino, level);
}

function wrapPino(pino: pinoLib.Logger, level: LogLevel): Logger {
  function emit(target: LogLevel, message: string, fields?: LogFields): void {
    if (!pino.isLevelEnabled(target)) return;
    const fn = pino[target];
    let prepared: LogFields | undefined;
    try {
      message = redactFields(message) as string;
      prepared = fields ? (redactFields(fields) as LogFields) : undefined;
    } catch {
      // The message is kept (the destination still scans it) so the call site can be found.
      prepared = { redaction: FIELDS_WITHHELD };
    }
    try {
      if (prepared) fn.call(pino, prepared, message);
      else fn.call(pino, message);
    } catch (error) {
      // A value pino cannot serialize must not make the log call throw. If the withheld line
      // fails too, the destination itself is broken: rethrow, as main did.
      try {
        fn.call(pino, { redaction: FIELDS_WITHHELD }, message);
      } catch {
        throw error;
      }
    }
  }

  return {
    level,
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (bindings) => {
      let child: pinoLib.Logger;
      try {
        child = pino.child(prepareBindings(bindings));
      } catch {
        child = pino.child({ redaction: FIELDS_WITHHELD });
      }
      return wrapPino(child, level);
    },
  };
}
