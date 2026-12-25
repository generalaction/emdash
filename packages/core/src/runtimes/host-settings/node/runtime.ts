import { mkdirSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { err, ok, type Result } from '@emdash/shared';
import { noopLogger, type Logger } from '@emdash/shared/logger';
import type { LeasedLiveModelProvider } from '@emdash/wire/rpc';
import { cell, expose, type Cell } from '@emdash/wire/state';
import {
  ConfigModel,
  readConfigFile,
  watchConfigFile,
  type ConfigFileWatcher,
} from '#services/config-model/node';
import { hostSettingsContract } from '../api/contract';
import type { HostSettingsError } from '../api/errors';
import {
  parseHostSettings,
  UNPARSABLE_FILE_KEPT_AT_KEY,
  type HostSettingsState,
  type UpdateHostSettingsInput,
} from '../api/schemas';
import { writeFileAtomically, writeFileFlushed } from './atomic-file';

/** The single key in the config model — one settings file per host. */
const HOST_KEY = 'host';

export type HostSettingsRuntimeOptions = {
  /** Absolute path of the settings JSON file in the host's emdash data directory. */
  settingsPath: string;
  logger?: Logger;
};

/**
 * Owns the per-host settings file (spec: activation-scripts-via-terminals, host
 * settings): lenient reads through the shared config model, a watcher so
 * out-of-band edits go live without a poll, and a serialized update path that
 * preserves unknown keys in the file.
 */
export class HostSettingsRuntime {
  private readonly settingsPath: string;
  private readonly logger: Logger;
  private readonly stateCell: Cell<HostSettingsState>;
  private readonly model: ConfigModel<HostSettingsState>;
  private readonly watcher: ConfigFileWatcher;
  /** Serializes updates so concurrent writes never tear the file. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  readonly stateHost: LeasedLiveModelProvider<typeof hostSettingsContract.state>;

  constructor(options: HostSettingsRuntimeOptions) {
    this.settingsPath = options.settingsPath;
    this.logger = options.logger ?? noopLogger;
    this.stateCell = cell<HostSettingsState>(
      { settings: {}, parseError: false },
      { name: 'host-settings' }
    );
    this.stateHost = expose(hostSettingsContract.state, {
      current: () => this.stateCell,
    });
    this.model = new ConfigModel<HostSettingsState>({
      read: async (_key, filePath) => {
        const entry = await readConfigFile(filePath, parseHostSettings);
        return { settings: entry.data, parseError: entry.parseError };
      },
      onChanged: (_key, entry) => this.stateCell.set(entry),
    });
    // The watcher needs the directory to exist; the data dir is host-owned, so
    // creating it here is idempotent bootstrap, not a side effect worth deferring.
    mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    this.watcher = watchConfigFile(this.settingsPath, () => {
      void this.refresh().catch((error) => {
        this.logger.warn?.(`host settings refresh failed: ${String(error)}`);
      });
    });
    void this.refresh().catch((error) => {
      this.logger.warn?.(`initial host settings read failed: ${String(error)}`);
    });
  }

  dispose(): void {
    this.watcher.dispose();
    this.model.dispose();
  }

  async get(): Promise<Result<HostSettingsState, HostSettingsError>> {
    const cached = this.model.get(HOST_KEY);
    if (cached) return ok(cached);
    try {
      return ok(await this.refresh());
    } catch (error) {
      return err({
        type: 'io-failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  update(input: UpdateHostSettingsInput): Promise<Result<HostSettingsState, HostSettingsError>> {
    const run = this.writeQueue.then(
      () => this.executeUpdate(input),
      () => this.executeUpdate(input)
    );
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private async executeUpdate(
    input: UpdateHostSettingsInput
  ): Promise<Result<HostSettingsState, HostSettingsError>> {
    try {
      // Merge into the raw file object — not the parsed model — so keys and values
      // this version doesn't know about survive the write (forward compatibility).
      const { raw, keptAside } = await this.readForUpdate();
      for (const key of ['shellSetup', 'worktreeRoot', 'tmux', 'watcherExclude'] as const) {
        const value = input[key];
        if (value === undefined) continue;
        if (value === null) delete raw[key];
        else raw[key] = value;
      }
      await mkdir(path.dirname(this.settingsPath), { recursive: true });
      try {
        await writeFileAtomically(this.settingsPath, `${JSON.stringify(raw, null, 2)}\n`);
      } catch (error) {
        // The unparsable file is still in place: don't leave one copy per failed save.
        if (keptAside) await rm(keptAside, { force: true });
        throw error;
      }
      return ok(await this.refresh());
    } catch (error) {
      return err({
        type: 'io-failed',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * A file that is not a JSON object can't be merged. Its bytes are kept aside next to it
   * and the replacement names that copy, which keeps the parse warning up until the file is
   * saved without that key.
   */
  private async readForUpdate(): Promise<{ raw: Record<string, unknown>; keptAside?: string }> {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.settingsPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { raw: {} };
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { raw: parsed as Record<string, unknown> };
      }
    } catch {
      // Not JSON: keep it aside below.
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const keptAt = `${this.settingsPath}.unparsable-${stamp}`;
    try {
      await writeFileFlushed(keptAt, bytes, 'wx', { like: this.settingsPath });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(keptAt, { force: true });
      throw error;
    }
    this.logger.warn?.(`host settings file did not parse; its content was kept at ${keptAt}`);
    return { raw: { [UNPARSABLE_FILE_KEPT_AT_KEY]: keptAt }, keptAside: keptAt };
  }

  private refresh(): Promise<HostSettingsState> {
    return this.model.refresh(HOST_KEY, this.settingsPath);
  }
}
