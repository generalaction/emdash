import type { MementoHandle } from './index';

export function handle<T>(value: T, options: { hasStoredValue?: boolean } = {}): MementoHandle<T> {
  let current = value;
  return {
    get value() {
      return current;
    },
    ready: Promise.resolve(),
    isPending: false,
    hasStoredValue: options.hasStoredValue ?? true,
    read: () => current,
    update: (next) => {
      current = typeof next === 'function' ? (next as (previous: T) => T)(current) : next;
    },
    reset: async () => {},
    flush: async () => {},
    autoPersist: () => (() => {}) as ReturnType<MementoHandle<T>['autoPersist']>,
    dispose: async () => {},
  };
}
