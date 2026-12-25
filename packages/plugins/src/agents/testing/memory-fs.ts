import type { PluginFs } from '@emdash/core/services/agent-plugins/api/plugins';

export function createMemoryFs(initial: Map<string, string> | Record<string, string> = {}) {
  const files = initial instanceof Map ? new Map(initial) : new Map(Object.entries(initial));
  const writes: Array<{ path: string; content: string }> = [];
  const fs: PluginFs = {
    read: async (path) => files.get(path) ?? null,
    write: async (path, content) => {
      files.set(path, content);
      writes.push({ path, content });
    },
    delete: async (path) => {
      files.delete(path);
    },
    exists: async (path) => files.has(path),
    list: async (prefix) => [...files.keys()].filter((path) => path.startsWith(prefix)),
  };
  return Object.assign(fs, { fs, files, writes });
}
