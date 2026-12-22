import { runWireComponentWorker } from '@emdash/wire/worker';
import { mementosComponent } from '@core/services/mementos/node';

if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

void runWireComponentWorker(mementosComponent);
