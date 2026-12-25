import type { UpdateOperations } from '@core/features/updates/node/wire-controller';
import { updateService } from './update-service';
import { formatUpdaterError } from './utils';

export const updateOperations: UpdateOperations = {
  checkForUpdates: () => updateService.checkForUpdates(),
  downloadUpdate: () => updateService.downloadUpdate(),
  quitAndInstall: () => updateService.quitAndInstall(),
  getState: () => updateService.getState(),
  formatError: formatUpdaterError,
};
