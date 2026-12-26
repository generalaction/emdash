import type { Scope } from '@emdash/shared/concurrency';
import { observe, type Readable } from './core';

export function pin(scope: Scope, nodes: readonly Readable<unknown>[]): void {
  for (const node of nodes) {
    observe(node, () => {}, { scope, immediate: false });
  }
}
