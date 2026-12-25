import {
  isRuntimeResolveError,
  runtimeResolveErrorAsError,
  type HostRuntimesClient,
  type RuntimeResolveError,
} from '@emdash/core/services/runtime-broker/api';

export type WorkspacesHostRuntimesClient = HostRuntimesClient;
export type WorkspacesRuntimeResolveError = RuntimeResolveError;

export function isWorkspacesRuntimeResolveError(
  value: unknown
): value is WorkspacesRuntimeResolveError {
  return isRuntimeResolveError(value);
}

export function throwWorkspacesRuntimeResolveError(error: RuntimeResolveError): never {
  throw runtimeResolveErrorAsError(error);
}
