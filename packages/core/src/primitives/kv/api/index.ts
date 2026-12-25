import { ok, type Result, type Serializable, toSerializedError } from '@emdash/shared';
import { z } from 'zod';

export type KeyValueStoreError =
  | { type: 'io'; key?: string; message: string; cause?: ReturnType<typeof toSerializedError> }
  | { type: 'decode'; key: string; message: string };

export type KeyValueStore = {
  get(key: string): Promise<Result<Serializable | null, KeyValueStoreError>>;
  set(key: string, value: Serializable): Promise<Result<void, KeyValueStoreError>>;
  delete(key: string): Promise<Result<void, KeyValueStoreError>>;
  getAll(): Promise<Result<Record<string, Serializable>, KeyValueStoreError>>;
};

export function createMemoryKeyValueStore(
  initial: Record<string, Serializable> = {}
): KeyValueStore {
  const values = new Map<string, Serializable>(Object.entries(initial));
  return {
    async get(key) {
      return ok(values.get(key) ?? null);
    },
    async set(key, value) {
      values.set(key, value);
      return ok();
    },
    async delete(key) {
      values.delete(key);
      return ok();
    },
    async getAll() {
      return ok(Object.fromEntries(values.entries()));
    },
  };
}

export function keyValueIoError(error: unknown, message: string, key?: string): KeyValueStoreError {
  return { type: 'io', key, message, cause: toSerializedError(error) };
}
