export type NativeInvocation =
  | {
      kind: 'argv';
      executable: string;
      argv: readonly string[];
    }
  | {
      kind: 'windows-command-line';
      executable: string;
      /** Preformatted arguments only, excluding the executable. Treat as opaque after creation. */
      rawArguments: string;
    };

/**
 * Whether cmd.exe reads this invocation's command line. Every `windows-command-line` invocation is
 * `cmd.exe` with `/c` or `/k`: a command after a cmd shell setup, a `.cmd`/`.bat` program, a shell
 * line run by cmd, or an interactive cmd shell after its setup. Batch-file launches also enable
 * command extensions and disable delayed expansion so their percent neutralization is effective.
 */
export function passesThroughCmd(invocation: NativeInvocation): boolean {
  return invocation.kind === 'windows-command-line';
}
