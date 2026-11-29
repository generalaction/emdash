import { noopLogger } from './noop';
import type { LogFields, Logger } from './types';

export type LogContextStore = {
  run<T>(logger: Logger, fn: () => T): T;
  get(): Logger | undefined;
};

class SyncLogContextStore implements LogContextStore {
  private current: Logger | undefined;

  run<T>(logger: Logger, fn: () => T): T {
    const previous = this.current;
    this.current = logger;
    try {
      return fn();
    } finally {
      this.current = previous;
    }
  }

  get(): Logger | undefined {
    return this.current;
  }
}

let rootLogger: Logger = noopLogger;
let contextStore: LogContextStore = new SyncLogContextStore();

export function setLogContextStore(store: LogContextStore): void {
  contextStore = store;
}

export function setRootLogger(logger: Logger): void {
  rootLogger = logger;
}

export function getCurrentLogger(): Logger {
  return contextStore.get() ?? rootLogger;
}

export function runWithLogger<T>(logger: Logger, fn: () => T): T {
  return contextStore.run(logger, fn);
}

export function withLogFields<T>(fields: LogFields, fn: () => T): T {
  return runWithLogger(getCurrentLogger().child(fields), fn);
}

export const log: Logger = {
  get level() {
    return getCurrentLogger().level;
  },
  debug(message, fields) {
    getCurrentLogger().debug(message, fields);
  },
  info(message, fields) {
    getCurrentLogger().info(message, fields);
  },
  warn(message, fields) {
    getCurrentLogger().warn(message, fields);
  },
  error(message, fields) {
    getCurrentLogger().error(message, fields);
  },
  child(bindings) {
    // Inside an explicit log context the child binds that context, as before. Outside one it
    // must not bind whichever root logger happens to be installed now: modules evaluated before
    // a process installs its root logger (for example a scope created at import time) would keep
    // the no-op logger forever. Such a child resolves the root logger when it logs instead.
    const context = contextStore.get();
    return context ? context.child(bindings) : rootChild({ ...bindings });
  },
};

/** Child of whatever root logger is installed at log time; rebinds once per root change. */
function rootChild(bindings: LogFields): Logger {
  let base: Logger | undefined;
  let bound: Logger = noopLogger;
  const resolve = (): Logger => {
    if (base !== rootLogger) {
      base = rootLogger;
      bound = rootLogger.child(bindings);
    }
    return bound;
  };
  return {
    get level() {
      return resolve().level;
    },
    debug: (message, fields) => resolve().debug(message, fields),
    info: (message, fields) => resolve().info(message, fields),
    warn: (message, fields) => resolve().warn(message, fields),
    error: (message, fields) => resolve().error(message, fields),
    child: (childBindings) => rootChild({ ...bindings, ...childBindings }),
  };
}
