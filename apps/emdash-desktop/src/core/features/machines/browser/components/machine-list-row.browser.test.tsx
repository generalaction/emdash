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

it('shows the SSH error, keeps its clicks from the row, and clears it on connect', async () => {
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

  // Stands in for the CollectionView row, which attaches the open handler to an ancestor.
  const openDetail = vi.fn();
  const byText = (text: string) =>
    [...container.querySelectorAll<HTMLElement>('*')].find((el) => el.textContent === text);

  try {
    await act(async () =>
      root.render(
        <div onClick={openDetail}>
          <MachineListRow machine={machine} />
        </div>
      )
    );
    const error = byText(message);
    expect(error).toBeDefined();

    await act(async () => error?.click());
    expect(openDetail).not.toHaveBeenCalled();

    await act(async () => byText(machine.name)?.click());
    expect(openDetail).toHaveBeenCalledTimes(1);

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
