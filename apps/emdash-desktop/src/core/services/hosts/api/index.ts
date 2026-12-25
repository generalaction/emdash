export type {
  ExplicitRecoveryCause,
  HostAvailabilityState,
  HostPreparingPhase,
} from './availability';

export {
  hostsContract,
  hostsDomain,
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
