import { hostRefEquals } from '@emdash/core/primitives/host/api';
import {
  containsAbsolute,
  resourceKeyFromFileRef,
  type HostFileRef,
} from '@emdash/core/primitives/path/api';

/** A file or folder the user deleted in Emdash. */
export type DeletedTarget = Readonly<{
  ref: HostFileRef;
  /** True for a folder: everything below it is gone too. */
  includeDescendants: boolean;
}>;

/** Whether `candidate` went with `target`. Compares path segments, so `dir` never covers `dir2`. */
export function isDeletedWith(target: DeletedTarget, candidate: HostFileRef): boolean {
  if (!target.includeDescendants) {
    return resourceKeyFromFileRef(target.ref) === resourceKeyFromFileRef(candidate);
  }
  return (
    hostRefEquals(target.ref.host, candidate.host) &&
    containsAbsolute(target.ref.path, candidate.path)
  );
}
