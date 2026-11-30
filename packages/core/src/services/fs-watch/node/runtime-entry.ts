import { runWireComponentWorker } from '@emdash/wire/worker';
import { initWorkerProcessLogging } from '@emdash/wire/worker/node';
import { fsWatchComponent, isNativeCallHung } from './component';

const logger = initWorkerProcessLogging('fs-watch-runtime');
void runWireComponentWorker(fsWatchComponent, {
  logger,
  exit: (code) => {
    // process.exit() would wait for the native call that never returned: kill the process instead,
    // once its last log line has been sent. Every other exit, start-up failures included, is normal.
    if (code !== 0 && isNativeCallHung()) {
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 100);
      return;
    }
    process.exit(code);
  },
});
