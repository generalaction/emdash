import {
  isLevelEnabled,
  prepareFields,
  resolveLogLevel,
  setRootLogger,
  type LogFields,
  type LogLevel,
  type Logger,
} from '@emdash/shared/logger';
import type { ContractClient } from '@emdash/wire/rpc';
import { loggingDomain, loggingWireContract } from '@core/primitives/logging/api/wire-contract';
import { domainClient } from '@core/primitives/wire/browser/connection';

type LoggingClient = ContractClient<typeof loggingWireContract>;

const level = resolveLogLevel({ envLevel: import.meta.env.VITE_LOG_LEVEL });

function isEnabled(target: LogLevel): boolean {
  return target === 'error' || isLevelEnabled(target, level);
}

function emit(target: LogLevel, input: unknown[]): void {
  if (!isEnabled(target)) return;
  // eslint-disable-next-line no-console
  console[target](...input);
  forwardToHost(target, input);
}

/** Fire-and-forget: logging must never throw or block, even before the wire is seeded. */
function forwardToHost(target: LogLevel, input: unknown[]): void {
  try {
    void domainClient<LoggingClient>(loggingDomain, loggingWireContract)
      .then((client) =>
        client.writeRendererLog({
          level: target,
          source: 'renderer',
          input: input.map((value) => prepareFields(value)),
        })
      )
      .catch(() => undefined);
  } catch {
    // Wire not seeded yet (early bootstrap, tests): console output already happened.
  }
}

export const log = {
  level,
  debug: (...input: unknown[]) => emit('debug', input),
  info: (...input: unknown[]) => emit('info', input),
  warn: (...input: unknown[]) => emit('warn', input),
  error: (...input: unknown[]) => emit('error', input),
};

/** Strict `Logger` over the renderer sink, so shared-package code can log in the renderer. */
export function createRendererLogger(bindings: LogFields = {}): Logger {
  // A snapshot, so a caller mutating its bindings object later does not change this logger.
  const own = { ...bindings };
  const write = (target: LogLevel, message: string, fields?: LogFields) => {
    if (!isEnabled(target)) return;
    const merged = fields ? { ...own, ...fields } : own;
    emit(target, Object.keys(merged).length > 0 ? [message, merged] : [message]);
  };
  return {
    level,
    debug: (message, fields) => write('debug', message, fields),
    info: (message, fields) => write('info', message, fields),
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    child: (childBindings) => createRendererLogger({ ...own, ...childBindings }),
  };
}

/**
 * Routes the ambient `log` from `@emdash/shared/logger` (used by Wire replicas and live models)
 * to the renderer sink; without it that log is a no-op in the renderer.
 */
export function installRendererRootLogger(): void {
  setRootLogger(createRendererLogger());
}
