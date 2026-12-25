import type { HostRef } from '@emdash/core/primitives/host/api';
import type { TerminalError, TerminalKey } from '@emdash/core/runtimes/terminals/api';
import {
  runtimeResolveErrorAsError,
  type HostRuntimesClient,
  type RuntimeBroker,
  type RuntimeResolveError,
} from '@emdash/core/services/runtime-broker/api';

export type TerminalsHostRuntimesClient = HostRuntimesClient;
export type TerminalsRuntimeBroker = Pick<RuntimeBroker, 'client'>;
export type TerminalsRuntimeKey = TerminalKey;
export type TerminalsRuntimeError = TerminalError;
export type TerminalsRuntimeResolveError = RuntimeResolveError;

export function throwTerminalsRuntimeResolveError(error: RuntimeResolveError): never {
  throw runtimeResolveErrorAsError(error);
}

export type TerminalsWorkspaceIdentity = Readonly<{
  workspaceId: string;
  host: HostRef;
  path: string;
  projectId: string;
}>;

export type TerminalsWorkspaceIdentityResolver = Readonly<{
  resolve(workspaceId: string): Promise<TerminalsWorkspaceIdentity | null>;
}>;
