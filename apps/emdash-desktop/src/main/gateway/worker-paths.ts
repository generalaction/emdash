import { join } from 'node:path';
import { app } from 'electron';
import { desktopWorkers, type DesktopWorkerId } from '@core/manifests/node/workers';

export function desktopWorkerPath(id: DesktopWorkerId): string {
  return join(app.getAppPath(), 'out', 'main', desktopWorkers[id].file);
}
