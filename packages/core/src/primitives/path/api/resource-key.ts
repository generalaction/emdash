import { hostRefKey } from '#primitives/host/api';
import { comparisonKeyForAbsolutePath } from './semantics';
import type { HostFileRef, ResourceKey } from './types';

const RESOURCE_KEY_VERSION = 'v1';

export function resourceKeyFromFileRef(ref: HostFileRef): ResourceKey {
  const pathKey = comparisonKeyForAbsolutePath(ref.path);
  return `${RESOURCE_KEY_VERSION}\0${hostRefKey(ref.host)}\0${pathKey}` as ResourceKey;
}
