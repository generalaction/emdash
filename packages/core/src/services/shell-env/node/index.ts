export {
  captureShellEnv,
  parseEnvOutput,
  resolveLoginShell,
  type CaptureShellEnvOptions,
} from './capture';
export { createUserShellEnvController } from './controller';
export { createShellEnvManager, type CreateShellEnvManagerOptions } from './manager';
export { buildUserShellEnvSeed } from './user-env';
export type { ShellEnvLogger, ShellEnvPlatform, ShellEnvPolicy } from './types';
