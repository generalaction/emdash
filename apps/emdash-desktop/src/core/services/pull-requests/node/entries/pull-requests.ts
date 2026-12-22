import { runWireComponentWorker } from '@emdash/wire/worker';
import { pullRequestsComponent } from '../component';

if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';

void runWireComponentWorker(pullRequestsComponent);
