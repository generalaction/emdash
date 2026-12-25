import type { DependencyId } from '@emdash/core/primitives/host-dependencies/api';
import {
  runtimeResolveErrorAsError,
  type HostRuntimesClient,
  type RuntimeBroker,
  type RuntimeResolveError,
} from '@emdash/core/services/runtime-broker/api';

export type AgentsDependencyId = DependencyId;
export type AgentsHostRuntimesClient = HostRuntimesClient;
export type AgentsRuntimeBroker = Pick<RuntimeBroker, 'client'>;
export type AgentsRuntimeResolveError = RuntimeResolveError;

export function throwAgentsRuntimeResolveError(error: RuntimeResolveError): never {
  throw runtimeResolveErrorAsError(error);
}
