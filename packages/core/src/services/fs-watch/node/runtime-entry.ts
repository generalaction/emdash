import { runWireComponentWorker } from '@emdash/wire/worker';
import { initWorkerProcessLogging } from '@emdash/wire/worker/node';
import { fsWatchComponent } from './component';

const logger = initWorkerProcessLogging('fs-watch-runtime');
void runWireComponentWorker(fsWatchComponent, {
  logger,
  // A failing worker may still be inside a native watcher call that never returns, and
  // process.exit() waits for it. Kill the process instead, once its last log line has been sent.
  exit: (code) => {
    if (code === 0) process.exit(0);
    setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100);
  },
});
