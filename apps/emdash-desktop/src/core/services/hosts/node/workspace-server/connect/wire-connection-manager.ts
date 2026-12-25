import {
  PROTOCOL_VERSION,
  workspaceWireContract,
  type WireInitializeResult,
} from '@emdash/core/workspace-server';
import { runWithTimeout, waitWithSignal } from '@emdash/shared/scheduling';
import type { Connection, ContractClient, WireTransport } from '@emdash/wire/rpc';
import type { WorkspaceServerTarget } from '../../../api/targets';
import type { WorkspaceServerSshPort } from '../ports';
import { initializeWorkspaceServerTransport } from './protocol';
import { openSshWorkspaceServerTransport } from './ssh-streamlocal-transport';

export type WorkspaceServerConnection = {
  target: WorkspaceServerTarget;
  client: ContractClient<typeof workspaceWireContract>;
  connection: Connection;
  ready(): Promise<WireInitializeResult>;
  currentHandshake(): WireInitializeResult | undefined;
};

export interface WorkspaceServerDialer {
  dialOnce(
    target: WorkspaceServerTarget,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<WireInitializeResult>;
}

export type WorkspaceServerDialerOptions = {
  client?: { id: string; appVersion: string };
  ssh?: WorkspaceServerSshPort;
  openTransport?: (target: WorkspaceServerTarget) => Promise<WireTransport>;
};

/** Provisioning probes only. Retained connections and retries belong to the Host supervisor. */
export function createWorkspaceServerDialer(
  options: WorkspaceServerDialerOptions
): WorkspaceServerDialer {
  return {
    dialOnce: (target, dialOptions = {}) => dialOnce(target, options, dialOptions),
  };
}

function openWorkspaceServerTransport(
  target: WorkspaceServerTarget,
  options: WorkspaceServerDialerOptions
): Promise<WireTransport> {
  if (!options.ssh) throw new Error('SSH control is required for a remote workspace-server target');
  return openSshWorkspaceServerTransport(target, options.ssh);
}

async function dialOnce(
  target: WorkspaceServerTarget,
  managerOptions: WorkspaceServerDialerOptions,
  options: { signal?: AbortSignal; timeoutMs?: number }
): Promise<WireInitializeResult> {
  const open =
    managerOptions.openTransport ??
    ((next: WorkspaceServerTarget) => openWorkspaceServerTransport(next, managerOptions));
  const openPromise = Promise.resolve().then(() => open(target));
  let transport: WireTransport | undefined;

  try {
    return await runWithTimeout(
      async (timeoutSignal) => {
        const candidate = await waitWithSignal(openPromise, timeoutSignal);
        transport = candidate;
        return await waitWithSignal(
          initializeWorkspaceServerTransport(
            candidate,
            PROTOCOL_VERSION,
            managerOptions.client
          ),
          timeoutSignal
        );
      },
      {
        timeoutMs: options.timeoutMs ?? 5_000,
        signal: options.signal,
      }
    );
  } finally {
    if (transport) {
      transport.close?.();
    } else {
      void openPromise.then(
        (lateTransport) => lateTransport.close?.(),
        () => {}
      );
    }
  }
}
