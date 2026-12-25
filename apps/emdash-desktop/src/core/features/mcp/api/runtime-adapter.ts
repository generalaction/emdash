import {
  runtimeResolveErrorAsError,
  type HostRuntimesClient,
  type RuntimeBroker,
  type RuntimeResolveError,
} from '@emdash/core/services/runtime-broker/api';

export type McpHostRuntimesClient = HostRuntimesClient;
export type McpRuntimeBroker = Pick<RuntimeBroker, 'client'>;
export type McpRuntimeResolveError = RuntimeResolveError;

export function throwMcpRuntimeResolveError(error: RuntimeResolveError): never {
  throw runtimeResolveErrorAsError(error);
}
