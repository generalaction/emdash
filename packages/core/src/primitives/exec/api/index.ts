export {
  assertFitsOneArgument,
  canDoubleQuoteInWindowsShells,
  CommandTooLongError,
  formatCommandLine,
  formatPowerShellBatchCommandLine,
  formatPowerShellNativeCommandLine,
  formatWindowsBatchCommandLine,
  formatWindowsCmdSetupCommandLine,
  formatPosixTrampoline,
  MAX_ARGUMENT_BYTES,
  quoteArg,
  quotePowerShellString,
  UnquotableShellArgumentError,
  type Command,
  type ShellFamily,
} from './command';
export type {
  EnvSource,
  ExecContextOptions,
  ExecStreamingResult,
  IExecutionContext,
} from './execution-context';
export { loopbackCurlCommand, type LoopbackCurlPlatform } from './loopback-curl';
export { passesThroughCmd, type NativeInvocation } from './native-invocation';
export type { CommandSpec } from './command-spec';
