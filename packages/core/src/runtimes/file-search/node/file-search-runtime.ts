import type { Result } from '@emdash/shared';
import {
  createConcurrencyLimiter,
  createScope,
  type ConcurrencyLimiter,
  type Scope,
} from '@emdash/shared/concurrency';
import type Database from 'better-sqlite3';
import { DEFAULT_SEARCH_EXCLUDE } from '#primitives/exclusion-policy/api';
import type { EnvSource } from '#primitives/exec/api';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import type {
  ContentSearchError,
  ContentSearchInput,
  ContentSearchResult,
  EvictRootInput,
  FileSearchUnregisterRootError,
  PathSearchError,
  PathSearchInput,
  PathSearchResult,
} from '#runtimes/file-search/api';
import type { IWatchService } from '#services/fs-watch/api';
import { createActiveRootHost, type ActiveRootHost } from './api/active-root-host';
import type { ContentSearchContext } from './content/content-searcher';
import { RipgrepContentSearcher } from './content/ripgrep/ripgrep-content-searcher';
import { searchRootContent } from './content/root-content-search';
import { DefaultFileSearchExclusions } from './exclusions';
import { NodePathScanner } from './path/index/scanner';
import { searchColdPaths, searchRootPaths } from './path/root-path-search';
import { createRegisteredRoot } from './root/registered-root';
import { NodeFileSearchRootResolver } from './root/root-identity';
import { FileSearchRootRegistry } from './root/root-registry';
import { GenerationReclaimer } from './storage/generation-reclaimer';
import { SqliteFileSearchStore } from './storage/sqlite-file-search-store';
import type { FileSearchDb } from './storage/store';

const DEFAULT_MAX_CONCURRENT_SCANS = 2;
const DEFAULT_MAX_CONCURRENT_CONTENT_SEARCHES = 4;
const DEFAULT_MAX_CONCURRENT_WATCH_STARTS = 4;

export type FileSearchRuntimeOptions = Readonly<{
  handle: StoreHandle<FileSearchDb, Database.Database>;
  watcher: IWatchService;
  ripgrepPath?: string;
  env?: EnvSource;
  maxConcurrentScans?: number;
  maxConcurrentContentSearches?: number;
  maxConcurrentWatchStarts?: number;
  onError?: (context: string, error: unknown) => void;
}>;

/** Host-scoped composition root for durable root, path, and content search. */
export class FileSearchRuntime {
  readonly activeRoots: ActiveRootHost;
  private readonly scope: Scope;
  private readonly roots: FileSearchRootRegistry;
  private readonly store: SqliteFileSearchStore;
  private readonly resolver: NodeFileSearchRootResolver;
  private readonly contentLimiter: ConcurrencyLimiter;
  private readonly contentSearcher: RipgrepContentSearcher;
  private disposePromise: Promise<void> | undefined;

  constructor(options: FileSearchRuntimeOptions) {
    const onError = options.onError ?? (() => {});
    this.scope = createScope({
      label: 'file-search-runtime',
      onCleanupError: (error) => onError('file-search cleanup failed', error),
    });
    const reclaimer: { current?: GenerationReclaimer } = {};
    this.store = new SqliteFileSearchStore(options.handle, () => reclaimer.current?.request());
    reclaimer.current = new GenerationReclaimer(this.store, this.scope, onError);
    reclaimer.current.request();
    this.resolver = new NodeFileSearchRootResolver();

    try {
      const defaultContentExclusions = new DefaultFileSearchExclusions();
      const scanner = new NodePathScanner();
      const scanLimiter = createConcurrencyLimiter(
        options.maxConcurrentScans ?? DEFAULT_MAX_CONCURRENT_SCANS
      );
      const watchLimiter = createConcurrencyLimiter(
        options.maxConcurrentWatchStarts ?? DEFAULT_MAX_CONCURRENT_WATCH_STARTS
      );
      this.contentLimiter = createConcurrencyLimiter(
        options.maxConcurrentContentSearches ?? DEFAULT_MAX_CONCURRENT_CONTENT_SEARCHES
      );
      this.contentSearcher = new RipgrepContentSearcher({
        executable: options.ripgrepPath,
        env: options.env ?? (async () => process.env),
        exclusions: defaultContentExclusions,
      });
      this.roots = new FileSearchRootRegistry({
        catalog: this.store,
        resolver: this.resolver,
        createRoot: (record, scope, rootExclusions, exclusionsFingerprint) =>
          createRegisteredRoot({
            record,
            indexStore: this.store,
            watcher: options.watcher,
            scanner,
            exclusions: rootExclusions,
            exclusionsFingerprint,
            scope,
            scanLimiter,
            watchLimiter,
            onError,
          }),
        compileExclusions: (patterns) => new DefaultFileSearchExclusions({ patterns }),
        defaultExclusionPatterns: DEFAULT_SEARCH_EXCLUDE,
        scope: this.scope,
        onError,
      });
      this.activeRoots = createActiveRootHost({ registry: this.roots, scope: this.scope });
      void this.roots.startCatalogValidation();
    } catch (error) {
      void this.scope.dispose(error);
      throw error;
    }
  }

  evictRoot(input: EvictRootInput): Promise<Result<void, FileSearchUnregisterRootError>> {
    return this.roots.evictRoot(input);
  }

  async searchPaths(input: PathSearchInput): Promise<Result<PathSearchResult, PathSearchError>> {
    const root = this.roots.resolveRegisteredRoot(input.root);
    if (root.success) return searchRootPaths(root.data, input, this.store);
    if (root.error.type !== 'root-not-registered') return root;
    return searchColdPaths(this.resolver.comparisonKey(input.root), input, this.store) ?? root;
  }

  searchContent(
    input: ContentSearchInput,
    context: ContentSearchContext
  ): Promise<Result<ContentSearchResult, ContentSearchError>> {
    const root = this.roots.resolveRegisteredRoot(input.root);
    return root.success
      ? searchRootContent(root.data, input, context, {
          limiter: this.contentLimiter,
          searcher: this.contentSearcher,
        })
      : Promise.resolve(root);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    try {
      await this.activeRoots.dispose();
      await this.roots.dispose();
    } finally {
      await this.scope.dispose(new Error('File-search runtime disposed'));
    }
  }
}
