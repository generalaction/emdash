export {
  hostAvailabilityStateSchema,
  hostReadySchema,
  type ExplicitRecoveryCause,
  type HostAvailability,
  type HostAvailabilityState,
  type HostPreparingPhase,
  type HostReady,
  type RecoveryCause,
} from './availability';
export type {
  SshWorkspaceServerTarget,
  WorkspaceServerTarget,
} from './targets';

export {
  hostsContract,
  hostsDomain,
  hostServerStateSchema,
  hostServerStatusSchema,
  isServerUsable,
  type HostServerRuntime,
  type HostServerState,
  type HostServerStatus,
} from './contract';

export type HostInvalidation = {
  connectionId: string;
  reason: 'reconnect-failed' | 'machine-mutation' | 'connection-lost';
};

export type MachineMutationEvents = {
  on(name: 'machine:mutated', handler: (event: { connectionId: string }) => void): () => void;
};
