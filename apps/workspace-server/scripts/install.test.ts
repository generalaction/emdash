import { spawn, spawnSync } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installScript = resolve(appDirectory, 'install.sh');

describe('workspace-server install.sh', () => {
  it('is valid POSIX shell syntax', () => {
    const result = spawnSync('sh', ['-n', installScript]);

    expect(result.status).toBe(0);
    expect(result.stderr.toString()).toBe('');
  });

  it('rejects unknown options with an install failure', () => {
    const result = spawnSync('sh', [installScript, '--unknown']);

    expect(result.status).toBe(42);
    expect(result.stderr.toString()).toContain("unknown option '--unknown'");
  });

  it('rejects unsupported base URL protocols before probing the host', () => {
    const result = spawnSync('sh', [installScript, '--base-url', 'ftp://example.test']);

    expect(result.status).toBe(41);
    expect(result.stderr.toString()).toContain('base URL must use https, http, or file');
  });

  it('requires an explicit immutable version', () => {
    const result = spawnSync('sh', [installScript]);

    expect(result.status).toBe(42);
    expect(result.stderr.toString()).toContain('--version is required');
  });

  it('installs a pinned version atomically and skips the artifact on a repeated run', async (ctx) => {
    // POSIX-only: the installer atomically swaps a `current` symlink, which Windows cannot
    // create without extra privileges.
    if (process.platform === 'win32') ctx.skip();
    const fixture = await createFixture({ os: 'Linux', machine: 'x86_64' });

    try {
      const first = spawnSync('sh', fixture.args, { env: fixture.env });
      expect(first.status, first.stderr.toString()).toBe(0);
      expect(await readlink(resolve(fixture.home, '.emdash/workspace-server/current'))).toBe(
        `versions/${fixture.version}`
      );
      expect(await readLog(fixture.logs.tar)).toContain('--warning=no-unknown-keyword');
      expect(await readLog(fixture.logs.checksum)).toEqual(['sha256sum -c -']);

      const second = spawnSync('sh', fixture.args, { env: fixture.env });
      expect(second.status, second.stderr.toString()).toBe(0);
      expect(await readLog(fixture.logs.curl)).toHaveLength(3);
    } finally {
      await fixture.cleanup();
    }
  });

  it('installs on Apple silicon macOS with BSD userland and replaces current atomically', async (ctx) => {
    // POSIX-only: the installer atomically swaps a `current` symlink, which Windows cannot
    // create without extra privileges.
    if (process.platform === 'win32') ctx.skip();
    const fixture = await createFixture({ os: 'Darwin', machine: 'arm64' });
    const root = resolve(fixture.home, '.emdash/workspace-server');
    const previousVersion = '1.0.0';
    await mkdir(resolve(root, 'versions', previousVersion, 'bin'), { recursive: true });
    await writeExecutable(
      resolve(root, 'versions', previousVersion, 'bin/emdash-workspace-server'),
      'exit 0'
    );
    await symlink(`versions/${previousVersion}`, resolve(root, 'current'));

    try {
      const first = spawnSync('sh', fixture.args, { env: fixture.env });
      expect(first.status, first.stderr.toString()).toBe(0);
      expect(await readlink(resolve(root, 'current'))).toBe(`versions/${fixture.version}`);
      expect(await readLog(fixture.logs.tar)).not.toContain('--warning=no-unknown-keyword');
      expect(await readLog(fixture.logs.checksum)).toEqual(['shasum -a 256 -c -']);
      expect(await readLog(fixture.logs.node)).toEqual(['--input-type=module', '-e']);
      // BSD mv has no -T. Check the options only: the temp paths are random and can contain "-T".
      const mvOptionsWithT = (await readLog(fixture.logs.mv)).filter((line) =>
        line.split(' ').some((arg) => /^-[A-Za-z]*T/.test(arg))
      );
      expect(mvOptionsWithT).toEqual([]);

      const second = spawnSync('sh', fixture.args, { env: fixture.env });
      expect(second.status, second.stderr.toString()).toBe(0);
      expect(await readLog(fixture.logs.curl)).toHaveLength(3);
    } finally {
      await fixture.cleanup();
    }
  });

  it('rejects Intel macOS because no artifact is published for it', async () => {
    const fixture = await createFixture({ os: 'Darwin', machine: 'x86_64' });

    try {
      const result = spawnSync('sh', fixture.args, { env: fixture.env });
      expect(result.status).toBe(40);
      expect(result.stderr.toString()).toContain('only published for Apple silicon');
      expect(await readLog(fixture.logs.curl)).toHaveLength(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('exits on SIGINT without continuing the install', async (ctx) => {
    if (process.platform === 'win32') ctx.skip();
    const fixture = await createFixture({ os: 'Linux', machine: 'x86_64', downloadDelay: 1 });
    const versionDir = resolve(fixture.home, '.emdash/workspace-server/versions', fixture.version);
    const child = spawn('sh', fixture.args, {
      env: fixture.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    try {
      await waitForLog(fixture.logs.curl, (lines) => lines.length > 0);
      child.kill('SIGINT');
      const result = await waitForExit(child);
      expect(result.status, stderr).toBe(130);
      await expect(access(versionDir)).rejects.toThrow();
    } finally {
      child.kill('SIGKILL');
      await fixture.cleanup();
    }
  }, 30_000);

  it.each([
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ] as const)(
    'exits on %s without continuing the install',
    async (signal, status) => {
      if (process.platform === 'win32') return;
      const fixture = await createFixture({ os: 'Linux', machine: 'x86_64', downloadDelay: 1 });
      const versionDir = resolve(
        fixture.home,
        '.emdash/workspace-server/versions',
        fixture.version
      );
      const child = spawn('sh', fixture.args, {
        env: fixture.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const resultPromise = waitForExit(child);

      try {
        await waitForLog(fixture.logs.curl, (lines) => lines.length > 0);
        child.kill(signal);
        const result = await resultPromise;
        expect(result.status, result.stderr).toBe(status);
        await expect(access(versionDir)).rejects.toThrow();
      } finally {
        child.kill('SIGKILL');
        await fixture.cleanup();
      }
    },
    30_000
  );

  it('waits for a slow incumbent lock for more than seven seconds', async (ctx) => {
    if (process.platform === 'win32') ctx.skip();
    const fixture = await createFixture({ os: 'Linux', machine: 'x86_64', downloadDelay: 12 });
    const holder = spawn('sh', fixture.args, {
      env: fixture.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const holderResultPromise = waitForExit(holder);

    try {
      await waitForLog(fixture.logs.curl, (lines) => lines.length > 0);
      const contender = spawn('sh', fixture.args, {
        env: fixture.env,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const contenderResult = await waitForExit(contender);
      const holderResult = await holderResultPromise;
      expect(holderResult.status, holderResult.stderr).toBe(0);
      expect(contenderResult.status, contenderResult.stderr).toBe(0);
      expect(await readlink(resolve(fixture.home, '.emdash/workspace-server/current'))).toBe(
        'versions/' + fixture.version
      );
    } finally {
      holder.kill('SIGKILL');
      await fixture.cleanup();
    }
  }, 45_000);

  it('reclaims an old lock without a pid file', async (ctx) => {
    if (process.platform === 'win32') ctx.skip();
    const fixture = await createFixture({ os: 'Linux', machine: 'x86_64' });
    const lock = resolve(fixture.home, '.emdash/workspace-server/install.lock');
    await mkdir(lock, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);

    try {
      const result = spawnSync('sh', fixture.args, { env: fixture.env });
      expect(result.status, result.stderr.toString()).toBe(0);
      expect(await readlink(resolve(fixture.home, '.emdash/workspace-server/current'))).toBe(
        `versions/${fixture.version}`
      );
    } finally {
      await fixture.cleanup();
    }
  }, 60_000);

  it('serializes six racing installers without losing the lock', async (ctx) => {
    if (process.platform === 'win32') ctx.skip();
    const fixture = await createFixture({ os: 'Linux', machine: 'x86_64', downloadDelay: 0.02 });
    const current = resolve(fixture.home, '.emdash/workspace-server/current');

    try {
      for (let round = 0; round < 40; round += 1) {
        const children = Array.from({ length: 6 }, () =>
          spawn('sh', fixture.args, { env: fixture.env, stdio: ['ignore', 'ignore', 'pipe'] })
        );
        const results = await Promise.all(children.map(waitForExit));
        for (const result of results) {
          expect(result.status, result.stderr).toBe(0);
        }
        expect(await readlink(current)).toBe(`versions/${fixture.version}`);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 120_000);
});

type FixtureOptions = {
  os: 'Linux' | 'Darwin';
  machine: 'x86_64' | 'arm64';
  downloadDelay?: number;
};

/**
 * Builds a fake release mirror plus a `bin/` directory of mocked host tools.
 * Linux fixtures mimic GNU coreutils and GNU tar; Darwin fixtures mimic the
 * BSD userland macOS ships (no `sha256sum`, `shasum` instead, a `tar` that
 * rejects `--warning`, and an `mv` without `-T`).
 */
async function createFixture(options: FixtureOptions) {
  const directory = await mkdtemp(resolve(tmpdir(), 'emdash-install-script-'));
  const source = resolve(directory, 'source');
  const home = resolve(directory, 'home');
  const bin = resolve(directory, 'bin');
  const logs = {
    curl: resolve(directory, 'curl.log'),
    checksum: resolve(directory, 'checksum.log'),
    tar: resolve(directory, 'tar.log'),
    mv: resolve(directory, 'mv.log'),
    node: resolve(directory, 'node.log'),
  };
  const version = '1.2.3';
  const isDarwin = options.os === 'Darwin';
  const artifactOs = isDarwin ? 'darwin' : 'linux';
  const artifactArch = options.machine === 'x86_64' ? 'x64' : 'arm64';
  const artifact = `emdash-workspace-server-${version}-${artifactOs}-${artifactArch}.tar.gz`;
  await Promise.all([
    mkdir(resolve(source, version), { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(bin, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(resolve(source, version, artifact), 'fixture archive'),
    writeFile(resolve(source, version, `${artifact}.sha256`), `${'a'.repeat(64)}  ${artifact}\n`),
    writeExecutable(
      resolve(bin, 'uname'),
      `case "$1" in -s) printf '${options.os}\\n' ;; -m) printf '${options.machine}\\n' ;; esac`
    ),
    isDarwin
      ? writeExecutable(
          resolve(bin, 'getconf'),
          `echo 'getconf: no such configuration parameter' >&2; exit 1`
        )
      : writeExecutable(resolve(bin, 'getconf'), `printf 'glibc 2.36\\n'`),
    writeExecutable(
      resolve(bin, 'curl'),
      `output=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --output) output=$2; shift 2 ;;
    --) shift; url=$1; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "$CURL_LOG"
# On Windows pathToFileURL yields file:///C:/..., which leaves "/C:/..." that sh cannot open.
src_path=\${url#file://}
case "$src_path" in /[A-Za-z]:/*) src_path=\${src_path#/} ;; esac
${options.downloadDelay === undefined ? '' : `sleep '${options.downloadDelay}'`}
cp "$src_path" "$output"`
    ),
    isDarwin
      ? writeExecutable(
          resolve(bin, 'sha256sum'),
          `echo 'sh: sha256sum: command not found' >&2; exit 127`
        )
      : writeExecutable(
          resolve(bin, 'sha256sum'),
          `printf 'sha256sum %s\\n' "$*" >> "$CHECKSUM_LOG"; cat >/dev/null`
        ),
    isDarwin
      ? writeExecutable(
          resolve(bin, 'shasum'),
          `printf 'shasum %s\\n' "$*" >> "$CHECKSUM_LOG"; cat >/dev/null`
        )
      : writeExecutable(
          resolve(bin, 'shasum'),
          `echo 'sh: shasum: command not found' >&2; exit 127`
        ),
    writeExecutable(
      resolve(bin, 'tar'),
      `destination=
for argument in "$@"; do
  printf '%s\\n' "$argument" >> "$TAR_LOG"
done
while [ "$#" -gt 0 ]; do
  case "$1" in
    --warning=*) ${isDarwin ? `echo 'tar: Option --warning is not supported' >&2; exit 1` : 'shift'} ;;
    --directory) destination=$2; shift 2 ;;
    *) shift ;;
  esac
done
mkdir -p "$destination/bin"
printf '#!/bin/sh\\nexit 0\\n' > "$destination/bin/emdash-workspace-server"
chmod +x "$destination/bin/emdash-workspace-server"
cat > "$destination/node" <<'NODE'
#!/bin/sh
set -eu
printf '%s\\n' "$1" "$2" >> "$NODE_LOG"
exec "$TEST_NODE" "$@"
NODE
chmod +x "$destination/node"`
    ),
    writeExecutable(
      resolve(bin, 'mv'),
      `printf '%s\\n' "$*" >> "$MV_LOG"
if [ "\${1-}" = "-Tf" ]; then
  ${
    isDarwin
      ? `echo 'mv: illegal option -- T' >&2; exit 64`
      : `shift
  if [ "\${1-}" = "--" ]; then shift; fi
  source=$1
  destination=$2
  rm -f -- "$destination"
  /bin/mv "$source" "$destination"`
  }
elif [ "\${1-}" = "--" ]; then
  /bin/mv "$2" "$3"
else
  /bin/mv "$@"
fi`
    ),
  ]);
  const env = {
    ...process.env,
    CURL_LOG: logs.curl,
    CHECKSUM_LOG: logs.checksum,
    TAR_LOG: logs.tar,
    MV_LOG: logs.mv,
    NODE_LOG: logs.node,
    TEST_NODE: process.execPath,
    HOME: home,
    PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`,
  };
  const baseUrl = pathToFileURL(source).href;
  return {
    version,
    home,
    logs,
    env,
    args: [installScript, '--base-url', baseUrl, '--version', version],
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

async function readLog(path: string): Promise<string[]> {
  try {
    return (await readFile(path, 'utf8')).split('\n').filter((line) => line !== '');
  } catch (error) {
    if (isMissingFile(error)) return [];
    throw error;
  }
}

function waitForExit(
  child: ReturnType<typeof spawn>
): Promise<{ status: number | null; stderr: string }> {
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  return new Promise((resolve) => {
    child.once('close', (status) => resolve({ status, stderr }));
  });
}

async function waitForLog(path: string, predicate: (lines: string[]) => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    if (predicate(await readLog(path))) return;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function writeExecutable(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/sh\nset -eu\n${body}\n`);
  await chmod(path, 0o755);
}
