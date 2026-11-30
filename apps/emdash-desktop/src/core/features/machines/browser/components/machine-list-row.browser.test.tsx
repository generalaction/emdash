import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { SshConfig } from '@core/primitives/ssh/api';
import type { HostAvailabilityState } from '@core/services/hosts/api';
import { useMachineAvailability } from '../use-machine-status-kind';
import { MachineListRow } from './machine-list-row';

vi.mock('../use-machine-status-kind', () => ({
  useMachineAvailability: vi.fn(),
}));

const machine: SshConfig = {
  id: 'machine-1',
  name: 'Development machine',
  host: 'dev.example.com',
  port: 22,
  username: 'dev',
  authType: 'agent',
};

it('shows the full SSH error until the machine connects', async () => {
  const message = '192.0.2.1: Connection refused\n192.0.2.2: Connection timed out';
  const unavailable: HostAvailabilityState = {
    kind: 'unavailable',
    recovery: 'eligible',
    issue: {
      type: 'host-unavailable',
      host: { type: 'remote', id: machine.id },
      reason: 'connection-failed',
      message,
    },
  };
  const availability = observable.box<HostAvailabilityState>(unavailable);
  vi.mocked(useMachineAvailability).mockImplementation(() => availability.get());

  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  try {
    await act(async () => root.render(<MachineListRow machine={machine} />));
    expect(container.textContent).toContain(message);

    await act(async () => {
      runInAction(() => availability.set({ kind: 'ready', generation: 1 }));
    });
    expect(container.textContent).toContain('Connected');
    expect(container.textContent).not.toContain(message);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
