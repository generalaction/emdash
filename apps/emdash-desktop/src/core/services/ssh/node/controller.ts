import { createController, type Controller } from '@emdash/wire/rpc';
import type { SshService } from '@core/primitives/ssh/api';
import { sshContract } from '../api';
import type { SshConnectionsModel } from './connections-model';

export function createSshWireController(
  service: SshService,
  connections: SshConnectionsModel
): Controller {
  return createController(sshContract, {
    connections: connections.host,
    getSshConfigHosts: () => service.getSshConfigHosts(),
    getSshConfigHost: ({ alias }) => service.getSshConfigHost(alias),
    testConnection: (input) => service.testConnection(input),
  });
}
