import { err, ok, type Result } from '@emdash/shared';
import {
  PATH_SEARCH_DEFAULT_LIMIT,
  type PathSearchError,
  type PathSearchInput,
  type PathSearchResult,
} from '#runtimes/file-search/api';
import { indexNotReady, toExpectedStoreError } from '../error-mapping';
import type { RegisteredRoot } from '../root/registered-root';
import type { PathIndexStore } from './index/path-index-store';

/** Executes one synchronous path-index query against a registered root. */
export function searchRootPaths(
  root: RegisteredRoot,
  input: PathSearchInput,
  store: PathIndexStore
): Result<PathSearchResult, PathSearchError> {
  const status = root.index.status;
  switch (status.kind) {
    case 'building':
      // Serve the generation published before this build (for example, by the previous session);
      // it may predate the current exclusions, so filter by them below.
      break;
    case 'failed': {
      const failure = status.failure;
      if ('expected' in failure) return err(failure.expected);
      throw failure.unexpected;
    }
    case 'ready':
      break;
  }

  try {
    const result = store.searchPaths(
      root.record.rootKey,
      input.query,
      input.kinds,
      input.limit ?? PATH_SEARCH_DEFAULT_LIMIT
    );
    if (result.kind !== 'ready') return err(indexNotReady(input.root));
    if (status.kind !== 'building') return ok({ hits: result.hits });
    return ok({ hits: result.hits.filter((hit) => !root.index.exclusions.excludes(hit.path)) });
  } catch (error) {
    const expected = toExpectedStoreError(
      input.root,
      error,
      'Unable to query the file-search index'
    );
    if (expected) return err(expected);
    throw error;
  }
}

/** Serves the cold published generation of a root with no active registration. */
export function searchColdPaths(
  rootKey: string,
  input: PathSearchInput,
  store: PathIndexStore
): Result<PathSearchResult, PathSearchError> | undefined {
  try {
    const result = store.searchPaths(
      rootKey,
      input.query,
      input.kinds,
      input.limit ?? PATH_SEARCH_DEFAULT_LIMIT
    );
    return result.kind === 'ready' ? ok({ hits: result.hits }) : undefined;
  } catch (error) {
    const expected = toExpectedStoreError(
      input.root,
      error,
      'Unable to query the file-search index'
    );
    if (expected) return err(expected);
    throw error;
  }
}
