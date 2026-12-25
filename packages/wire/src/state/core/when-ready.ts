import type { Scope } from '@emdash/shared/concurrency';
import type { Readable, Snapshot } from './node';
import { observe } from './observe';

export function whenReady<T>(node: Readable<T>, options: { scope: Scope }): Promise<Snapshot<T>> {
  const initial = node.__stateNode.currentSnapshot() as Snapshot<T>;
  if (options.scope.disposed || initial.status !== 'loading') return Promise.resolve(initial);

  let latest = initial;
  return new Promise<Snapshot<T>>((resolve) => {
    observe(
      node,
      (next) => {
        latest = next;
        if (next.status !== 'loading') resolve(next);
      },
      { scope: options.scope }
    );
    options.scope.add(() => resolve(latest));
  });
}
