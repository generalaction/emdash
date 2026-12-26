import { watch, type FSWatcher } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * The result of leniently reading a config file: a missing file yields the parser's
 * empty default with no error, a present-but-unparseable file yields the default
 * plus `parseError: true`. Lenient by design — a broken config must never block the
 * caller's flow; it degrades and surfaces the error as a flag.
 */
export type ConfigFileEntry<T> = {
  data: T;
  parseError: boolean;
};

/**
 * Reads one config file leniently. `parse` receives the raw content and reports
 * success plus the (defaulted) data — the shape `parseEmdashConfig` and friends
 * already produce.
 */
export async function readConfigFile<T>(
  filePath: string,
  parse: (content: string) => { success: boolean; data: T }
): Promise<ConfigFileEntry<T>> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
    const empty = parse('{}');
    return { data: empty.data, parseError: false };
  }
  // Windows PowerShell writes UTF-8 files with a byte order mark, which JSON.parse rejects.
  const parsed = parse(content.replace(/^\uFEFF/, ''));
  return { data: parsed.data, parseError: !parsed.success };
}

export type ConfigModelOptions<T> = {
  /** Loads the entry for a key; `source` is caller context (typically a path). */
  read: (key: string, source: string) => Promise<T>;
  /**
   * Fired after a refresh lands an entry that differs (deep-equality via JSON) from
   * the cached one — including the first load. Never fired after dispose. `source`
   * is the refresh's caller context (typically the file's location).
   */
  onChanged?: (key: string, entry: T, previous: T | undefined, source: string) => void;
  /** Called when a read fails; the last cached entry remains authoritative. */
  onReadError?: (key: string, error: unknown, previous: T | undefined, source: string) => void;
  /** Called after every successful read, including one whose value did not change. */
  onReadSuccess?: (key: string, entry: T, previous: T | undefined, source: string) => void;
};

/**
 * A keyed live model of config entries (spec: activation-scripts-via-terminals,
 * shared config model): cached entries readable synchronously off any blocking
 * path, coalesced refreshes per key, and change callbacks for the host's side
 * effects. Hosts drive refreshes from boot walks and watcher events; this class
 * owns only the cache discipline.
 */
export class ConfigModel<T> {
  private readonly entries = new Map<string, T>();
  private readonly reads = new Map<string, Promise<T>>();
  private readonly queuedReads = new Map<string, Promise<T>>();
  private readonly revisions = new Map<string, number>();
  private readonly options: ConfigModelOptions<T>;
  private disposed = false;

  constructor(options: ConfigModelOptions<T>) {
    this.options = options;
  }

  get(key: string): T | undefined {
    return this.entries.get(key);
  }

  /** Seeds a known fallback without reading or firing change side effects. */
  seed(key: string, entry: T): void {
    if (!this.disposed && !this.entries.has(key)) this.entries.set(key, entry);
  }

  /** Coalesced: concurrent refreshes of one key share a single read. */
  refresh(key: string, source: string): Promise<T> {
    const inFlight = this.reads.get(key);
    const queued = this.queuedReads.get(key);
    if (queued) return queued;
    if (inFlight) {
      const revision = this.revisions.get(key) ?? 0;
      const followUp = inFlight
        .catch(() => undefined)
        .then(() => {
          if (this.queuedReads.get(key) === followUp) this.queuedReads.delete(key);
          return this.startRead(key, source, revision);
        });
      this.queuedReads.set(key, followUp);
      return followUp;
    }
    return this.startRead(key, source, this.revisions.get(key) ?? 0);
  }

  private startRead(key: string, source: string, revision: number): Promise<T> {
    const read = (async () => {
      let entry: T;
      try {
        entry = await this.options.read(key, source);
      } catch (error) {
        if (!this.disposed && (this.revisions.get(key) ?? 0) === revision) {
          this.options.onReadError?.(key, error, this.entries.get(key), source);
        }
        throw error;
      }
      // Reads are often fire-and-forget; a disposed model must never store or
      // fire callbacks into a torn-down host. A delete also invalidates any read
      // already in flight so removal cannot resurrect a stale model entry.
      if (this.disposed || (this.revisions.get(key) ?? 0) !== revision) return entry;
      const previous = this.entries.get(key);
      this.entries.set(key, entry);
      this.options.onReadSuccess?.(key, entry, previous, source);
      const changed = previous === undefined || JSON.stringify(previous) !== JSON.stringify(entry);
      if (changed) this.options.onChanged?.(key, entry, previous, source);
      return entry;
    })().finally(() => {
      if (this.reads.get(key) === read) this.reads.delete(key);
    });
    this.reads.set(key, read);
    return read;
  }

  delete(key: string): void {
    this.entries.delete(key);
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    this.reads.delete(key);
    this.queuedReads.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    this.entries.clear();
    this.queuedReads.clear();
  }
}

export type ConfigFileWatcher = {
  dispose(): void;
};

/**
 * The watch-refresh half of the config-model pattern for a single standalone file
 * (e.g. a host settings file): watches the containing directory so create/delete of
 * the file itself is seen, debounces bursts, and calls `onChange` once per settle.
 * The directory must exist; the file need not.
 */
export function watchConfigFile(
  filePath: string,
  onChange: () => void,
  options?: {
    debounceMs?: number;
    caseSensitive?: boolean;
    /** The watch failed and is closed; no further changes are reported. */
    onError?: (error: unknown) => void;
  }
): ConfigFileWatcher {
  const debounceMs = options?.debounceMs ?? 100;
  const fileName = path.basename(filePath);
  const caseSensitive = options?.caseSensitive ?? process.platform !== 'win32';
  let timer: NodeJS.Timeout | null = null;
  let disposed = false;
  const watcher: FSWatcher = watch(path.dirname(filePath), (_event, changed) => {
    if (disposed) return;
    if (
      changed !== null &&
      (caseSensitive
        ? changed !== fileName
        : changed.toLocaleLowerCase('en-US') !== fileName.toLocaleLowerCase('en-US'))
    ) {
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!disposed) onChange();
    }, debounceMs);
  });
  const dispose = () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    watcher.close();
  };
  // Without a listener a watch error (e.g. the directory was removed) would be thrown.
  watcher.on('error', (error) => {
    if (disposed) return;
    dispose();
    options?.onError?.(error);
  });
  return { dispose };
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}
