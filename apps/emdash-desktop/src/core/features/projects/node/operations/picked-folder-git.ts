import { formatCommandLine } from '@emdash/core/primitives/exec/api';
import type { HostRef } from '@emdash/core/primitives/host/api';
import { createBoundExec, ExecError } from '@emdash/core/services/exec/api';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';

/** These two operations also work with published servers, whose ensureRepository accepts
 * an enclosing checkout as already initialized. No filenames need to cross SSH. */
export function createPickedFolderGit(
  executable: (connectionId?: string) => string,
  ssh: { getProxy(id: string): Pick<SshClientProxy, 'execScript'> | undefined }
) {
  return async (host: HostRef, path: string, operation: 'has-tracked-files' | 'init') => {
    const check = operation === 'has-tracked-files';
    const timeoutMs = check ? 10_000 : 30_000;
    const args = ['-C', path, ...(check ? ['ls-files', '--error-unmatch', '--', '.'] : ['init'])];
    const file = executable(host.type === 'remote' ? host.id : undefined);
    try {
      if (host.type === 'remote') {
        const proxy = ssh.getProxy(host.id);
        if (!proxy) throw new Error('The machine is not connected.');
        const command = formatCommandLine({ command: file, args }, 'posix');
        const result = await proxy.execScript(`exec ${command} >/dev/null`, { timeoutMs });
        if (result.exitCode !== 0) {
          throw new ExecError(file, args, result.exitCode, '', result.stderr);
        }
      } else {
        await createBoundExec({ file, cwd: process.cwd() }).execStreaming(args, () => {}, {
          timeoutMs,
        });
      }
      return true;
    } catch (error) {
      if (check && error instanceof ExecError && error.exitCode === 1) return false;
      throw error;
    }
  };
}

export type PickedFolderGit = ReturnType<typeof createPickedFolderGit>;
