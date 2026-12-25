export {
  captureShellEnv,
  parseEnvOutput,
  resolveLoginShell,
  type CaptureShellEnvOptions,
} from './capture';
export { createUserShellEnvController } from './controller';
export { createShellEnvManager, type CreateShellEnvManagerOptions } from './manager';
export { buildUserShellEnvSeed } from './user-env';
export { ensureUserBinDirsInPath } from './apply';
export { ensureWindowsNpmGlobalBinInPath } from './windows-env';
export type { ShellEnvLogger, ShellEnvManager, ShellEnvPlatform, ShellEnvPolicy } from './types';
export { SHELL_ENV_CAPTURE_GUARD } from './types';
