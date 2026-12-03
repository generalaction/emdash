/**
 * Vitest setup file that sets the run count and seed of every fast-check property in the
 * project, so property tests call `fc.assert(property)` without repeating run parameters.
 *
 * - `FC_NUM_RUNS` sets the number of runs per property (default 100).
 * - `FC_SEED` fixes the seed. In CI (`CI` set) the seed defaults to `CI_SEED` so a run is
 *   reproducible; locally it is random on every run, so repeated runs explore more inputs.
 *
 * A failing property prints `{ seed, path, endOnFailure: true }`. Pass that object as the
 * second argument of the failing `fc.assert` to replay the shrunk counterexample directly, or
 * rerun with `FC_SEED=<seed>` to replay the whole run. See agents/workflows/testing.md.
 *
 * Only node-environment projects load this file: browser projects have no `process.env`.
 */
import fc from 'fast-check';

const CI_SEED = 20251201;
const DEFAULT_NUM_RUNS = 100;

function readInteger(name, value) {
  if (value === undefined || value === '') return undefined;
  if (!/^-?\d+$/.test(value.trim())) {
    throw new Error(`${name} must be an integer, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}

const numRuns = readInteger('FC_NUM_RUNS', process.env.FC_NUM_RUNS) ?? DEFAULT_NUM_RUNS;
if (numRuns < 1) throw new Error(`FC_NUM_RUNS must be at least 1, got ${numRuns}`);

const seed =
  readInteger('FC_SEED', process.env.FC_SEED) ?? (process.env.CI ? CI_SEED : undefined);

fc.configureGlobal({ numRuns, ...(seed === undefined ? {} : { seed }) });
