import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatCommandLine } from '@emdash/core/primitives/exec/api';

// A stand-in for curl on the remote: `--output F -- URL` downloads an install.sh that records its
// arguments and selects the requested version; `-- URL` prints a channel pointer. Every URL is logged.
const FAKE_CURL = `#!/bin/sh
out=; url=
while [ $# -gt 0 ]; do
  case "$1" in --output) out=$2; shift 2 ;; --) url=$2; shift 2 ;; *) shift ;; esac
done
printf '%s\\n' "$url" >> "$FAKE_LOG"
if [ -n "$out" ]; then
  cat > "$out" <<'SCRIPT'
#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a"; done >> "$FAKE_LOG.install"
mkdir -p "$HOME/.emdash/workspace-server/versions/$4"
ln -sfn "versions/$4" "$HOME/.emdash/workspace-server/current"
SCRIPT
else
  printf '{"artifactVersion":"%s","protocolVersion":"%s"}' "$FAKE_POINTER_VERSION" "$FAKE_PROTOCOL"
fi
`;

/**
 * A remote whose login shell prints `before` and `after` around every command: each command line is
 * formatted exactly as the SSH proxy sends it and run by a real `/bin/sh` with `HOME` set to `home`.
 * Its fake `curl` and request logs live in `dir`, which the caller owns and removes in teardown.
 */
export async function createNoisyShellRemote(options: {
  dir: string;
  home: string;
  before?: string;
  after?: string;
  pointerVersion?: string;
  protocolVersion: string;
}) {
  await mkdir(options.dir, { recursive: true });
  const bin = await mkdtemp(path.join(options.dir, 'fake-bin-'));
  await writeFile(path.join(bin, 'curl'), FAKE_CURL);
  await chmod(path.join(bin, 'curl'), 0o755);
  const log = path.join(bin, 'requests.log');
  const lines: string[] = [];
  const env = {
    ...process.env,
    HOME: options.home,
    PATH: `${bin}:${process.env['PATH'] ?? '/usr/bin:/bin'}`,
    FAKE_LOG: log,
    FAKE_POINTER_VERSION: options.pointerVersion ?? '1.2.3',
    FAKE_PROTOCOL: options.protocolVersion,
    NOISE_BEFORE: options.before ?? '',
    NOISE_AFTER: options.after ?? '',
  };
  const proxy = {
    exec: (command: { command: string; args: string[] }, execOptions: { timeoutMs?: number }) =>
      new Promise<{ stdout: string; stderr: string; exitCode: number }>((resolve) => {
        const line = formatCommandLine(command, 'posix');
        lines.push(line);
        execFile(
          '/bin/sh',
          ['-c', `printf '%s' "$NOISE_BEFORE"; ${line}; s=$?; printf '%s' "$NOISE_AFTER"; exit $s`],
          { timeout: execOptions.timeoutMs, env, maxBuffer: 4 * 1024 * 1024 },
          (error, stdout, stderr) =>
            resolve({
              stdout,
              stderr,
              exitCode: error ? (typeof error.code === 'number' ? error.code : 124) : 0,
            })
        );
      }),
  };
  const read = (file: string) =>
    readFile(file, 'utf8').then(
      (text) => text,
      () => ''
    );
  return {
    proxy,
    /** Every command line sent, as the remote shell received it. */
    lines,
    requests: async () => (await read(log)).split('\n').filter(Boolean),
    installArgs: async () => (await read(`${log}.install`)).split('\n').filter(Boolean),
  };
}
