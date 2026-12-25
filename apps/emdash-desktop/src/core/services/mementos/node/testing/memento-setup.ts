import { mementosWireContract, type MementoCatalogEntry } from '@core/primitives/mementos/api';
import { MementoClient } from '@core/primitives/mementos/browser/memento-client';
import { MementoService } from '@core/services/mementos/node/memento-service';
import {
  MementoPersistenceService,
  mementosSqliteStore,
} from '@core/services/mementos/node/persistence';
import { createMementosWireController } from '@core/services/mementos/node/wire-controller';
import { createTestWire, type TestWire } from '@emdash/wire/testing';
import { vi } from 'vitest';

export async function readyWithFakeTimers(ready: Promise<void>): Promise<void> {
  let settled = false;
  const tracked = ready.then(() => {
    settled = true;
  });
  for (let attempt = 0; attempt < 20 && !settled; attempt += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
  await tracked;
}

export async function createSetup(
  cleanups: Array<() => Promise<void>>,
  options: {
    debounceMs?: number;
    catalog?: readonly MementoCatalogEntry[];
  } = {}
): Promise<{
  client: MementoClient;
  persistence: MementoPersistenceService;
  service: MementoService;
  wire: TestWire<typeof mementosWireContract>;
}> {
  const handle = await mementosSqliteStore.openTemp();
  const persistence = new MementoPersistenceService(handle);
  const service = new MementoService({ persistence });
  const wire = createTestWire(mementosWireContract, createMementosWireController(service));
  const client = new MementoClient(wire.client, {
    debounceMs: options.debounceMs,
    catalog: options.catalog,
    registerBeforeUnload: false,
  });
  cleanups.push(async () => {
    await client.dispose();
    await wire.dispose();
    await service.dispose();
  });
  return { client, persistence, service, wire };
}
