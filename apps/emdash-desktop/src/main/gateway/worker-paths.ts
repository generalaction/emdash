import { join } from 'node:path';
import { app } from 'electron';
import { desktopWorkers, type DesktopWorkerId } from '@core/manifests/node/workers';

export function desktopWorkerPath(id: DesktopWorkerId): string {
  // app.getAppPath() is stable regardless of which output chunk this module is
  // bundled into. import.meta.url would resolve to out/main/chunks/ after code
  // splitting and miss the sibling runtime files at out/main/.
  return join(app.getAppPath(), 'out', 'main', desktopWorkers[id].file);
}
