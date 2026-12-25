import { createScope } from '@emdash/shared/concurrency';
import { observe, flushStateTurn, type Readable, type Snapshot } from './core';

export type RecordedSnapshots<T> = {
  readonly snapshots: Snapshot<T>[];
  dispose(): Promise<void>;
};

export function recordSnapshots<T>(node: Readable<T>): RecordedSnapshots<T> {
  const scope = createScope();
  const snapshots: Snapshot<T>[] = [];
  observe(node, (current) => snapshots.push(current), { scope });
  return {
    snapshots,
    dispose: () => scope.dispose(),
  };
}

export async function settleAsync(turns = 4): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
    flushStateTurn();
  }
}
