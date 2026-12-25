import { enablePatches, Immer, type Patch } from 'immer';
import { readNodeEnv } from './node-env';

const configuredImmer = createConfiguredImmer();

// These exports must come from the configured instance. Besides containing the
// configuration in Wire, this makes patch initialization a data dependency of
// every consumer instead of a discardable module-evaluation side effect.
const applyPatches: typeof import('immer').applyPatches =
  configuredImmer.applyPatches.bind(configuredImmer);
const produce: typeof import('immer').produce = configuredImmer.produce;
const produceWithPatches: typeof import('immer').produceWithPatches =
  configuredImmer.produceWithPatches;

export { applyPatches, produce, produceWithPatches, type Patch };

function createConfiguredImmer(): Immer {
  // Immer registers its RFC-6902 patch plugin at module scope. Run that
  // registration while constructing the instance whose methods we export.
  enablePatches();

  // Auto-freeze is a dev-only correctness tripwire: it turns out-of-band
  // mutations into an immediate TypeError. It is disabled in production
  // because Object.freeze is O(N).
  return new Immer({ autoFreeze: readNodeEnv() !== 'production' });
}
