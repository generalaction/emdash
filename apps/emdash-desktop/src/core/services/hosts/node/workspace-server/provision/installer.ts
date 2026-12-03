import path from 'node:path';
import { quoteArg } from '@emdash/core/primitives/exec/api';
import {
  channelPointerPath,
  parseChannelPointer,
  protocolMajor,
  type ReleaseChannel,
} from '@emdash/core/workspace-server';
import type { SshClientProxy } from '@core/primitives/ssh/api/node/ssh-client-proxy';
import { validateWorkspaceServerVersion, type WorkspaceServerLayout } from '../layout';
import type { WorkspaceServerSshPort } from '../ports';

export const DEFAULT_WORKSPACE_SERVER_INSTALL_BASE_URL =
  'https://releases.emdash.sh/workspace-server';

const MANIFEST_MAX_BYTES = 16 * 1_024;
/**
 * A login shell may print before and after any command (a banner, an `echo` in a startup file), so
 * a read's own output is framed and only the frame is parsed. A fixed token suffices: startup output
 * does not contain it by accident, and a startup file written to forge it already controls the
 * account and could change the installation itself.
 */
export const CONTROL_READ_FRAME = 'emdash-control-read-3582';
// Each script sets `s` to its outcome: a status number, or a word only the script can print.
// One line without `!` or single quotes: csh and tcsh login shells reject a newline inside the
// quoted argument and expand `!` in it.
const MANIFEST_READ_SCRIPT =
  'if [ -f "$1" ]; then ' +
  `head -c ${MANIFEST_MAX_BYTES + 1} -- "$1"; s=$?; ` +
  'elif [ -e "$1" ] || [ -L "$1" ]; then s=not-regular; else s=missing; fi';

/** A command the control plane needs is not on the remote's non-interactive PATH. */
export class RemoteCommandMissingError extends Error {
  readonly name = 'RemoteCommandMissingError';

  constructor(readonly command: string) {
    super(`The machine has no \`${command}\` command on the PATH of an SSH command session`);
  }
}

/** Runs `script` with `$1` set to `arg`; returns only what it printed inside the frame. */
async function readFramed(
  proxy: SshClientProxy,
  script: string,
  arg: string,
  command: string,
  options: { signal?: AbortSignal; timeoutMs: number }
): Promise<{ output: string; status: string }> {
  const frame = `printf "%s begin\\n" ${CONTROL_READ_FRAME}; ${script}; printf "\\n%s end %s\\n" ${CONTROL_READ_FRAME} "$s"`;
  const result = await proxy.exec(
    { command: 'sh', args: ['-c', frame, 'sh', arg] },
    { ...options, maxStdoutBytes: 4 * MANIFEST_MAX_BYTES, maxStderrBytes: 4_096 }
  );
  const begin = result.stdout.indexOf(`${CONTROL_READ_FRAME} begin\n`);
  const end = result.stdout.lastIndexOf(`\n${CONTROL_READ_FRAME} end `);
  const status =
    begin >= 0 && end > begin
      ? result.stdout.slice(end + CONTROL_READ_FRAME.length + 6).split('\n')[0]
      : undefined;
  if (status === '127' || (status === undefined && begin < 0 && result.exitCode === 127))
    throw new RemoteCommandMissingError(status === '127' ? command : 'sh');
  // No complete frame: the read did not run to the end, so it says nothing about the files.
  if (status === undefined)
    throw new Error(`Could not read ${arg}: ${result.stderr.trim() || `exit ${result.exitCode}`}`);
  return { output: result.stdout.slice(begin + CONTROL_READ_FRAME.length + 7, end), status };
}

export type WorkspaceServerInstallErrorCode =
  | 'unsupported-platform'
  | 'artifact-download-failed'
  | 'install-failed';

export class WorkspaceServerInstallError extends Error {
  readonly name = 'WorkspaceServerInstallError';

  constructor(
    readonly code: WorkspaceServerInstallErrorCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
  }
}

export type WorkspaceServerInstallerOptions = {
  ssh: WorkspaceServerSshPort;
  baseUrl?: string;
  releaseChannel?: ReleaseChannel;
};

export type WorkspaceServerInstallOptions = {
  connectionId: string;
  layout: WorkspaceServerLayout;
  signal?: AbortSignal;
  version?: string;
};

export class WorkspaceServerInstaller {
  private readonly ssh: WorkspaceServerSshPort;
  private readonly baseUrl: string;
  private readonly releaseChannel: ReleaseChannel;

  constructor(options: WorkspaceServerInstallerOptions) {
    this.ssh = options.ssh;
    this.baseUrl = options.baseUrl ?? DEFAULT_WORKSPACE_SERVER_INSTALL_BASE_URL;
    this.releaseChannel = options.releaseChannel ?? 'stable';
  }

  async installedVersion(
    connectionId: string,
    layout: WorkspaceServerLayout,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const proxy = await this.ssh.ensureProxy(connectionId);
    return await this.installedVersionFromProxy(proxy, layout, signal);
  }

  /**
   * Reads an installed artifact's manifest. Only a framed read that ran and found the file missing,
   * not a regular file, over the size bound, or not a manifest reports damage. Anything else (a
   * timeout, a lost connection, no complete frame, any other status) throws: this attempt failed,
   * and nothing about the installation is known. A missing `sh` or `head` throws
   * `RemoteCommandMissingError`. The path reaches a constant script as `$1`.
   */
  async installedManifest(
    connectionId: string,
    layout: WorkspaceServerLayout,
    version: string,
    signal?: AbortSignal
  ): Promise<{ protocolMajor: number } | { damaged: string }> {
    const manifest = path.posix.join(layout.versionDirectory(version), 'manifest.json');
    const proxy = await this.ssh.ensureProxy(connectionId);
    const { output, status } = await readFramed(proxy, MANIFEST_READ_SCRIPT, manifest, 'head', {
      signal,
      timeoutMs: 5_000,
    });
    if (status === 'missing') return { damaged: `version ${version} has no manifest.json` };
    if (status === 'not-regular')
      return { damaged: `the manifest.json of version ${version} is not a regular file` };
    if (status !== '0') throw new Error(`Could not read ${manifest}: head exited ${status}`);
    if (Buffer.byteLength(output) > MANIFEST_MAX_BYTES)
      return { damaged: `the manifest.json of version ${version} is larger than 16 KiB` };
    try {
      const declared: unknown = JSON.parse(output)?.protocolVersion;
      if (typeof declared === 'string') return { protocolMajor: protocolMajor(declared) };
    } catch {
      // Not a manifest: reported below.
    }
    return { damaged: `the manifest.json of version ${version} is not a valid manifest` };
  }

  async install(options: WorkspaceServerInstallOptions): Promise<void> {
    const selectedVersion =
      options.version ?? (await this.availableVersion(options.connectionId, options.signal));
    const command = buildWorkspaceServerInstallCommand(this.baseUrl, selectedVersion);
    const proxy = await this.ssh.ensureProxy(options.connectionId);
    const result = await proxy.execScript(command, {
      signal: options.signal,
      timeoutMs: 5 * 60_000,
      maxStdoutBytes: 256 * 1_024,
      maxStderrBytes: 256 * 1_024,
    });
    if (result.exitCode !== 0) {
      const code =
        result.exitCode === 40
          ? 'unsupported-platform'
          : result.exitCode === 41
            ? 'artifact-download-failed'
            : 'install-failed';
      throw new WorkspaceServerInstallError(
        code,
        `Workspace-server installation failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`
      );
    }

    const installedVersion = await this.installedVersionFromProxy(
      proxy,
      options.layout,
      options.signal
    );
    if (installedVersion !== selectedVersion) {
      throw new WorkspaceServerInstallError(
        'install-failed',
        installedVersion === undefined
          ? `Workspace-server installation did not select requested version ${selectedVersion}`
          : `Workspace-server installation installed ${installedVersion} instead of ${selectedVersion}`
      );
    }
  }

  private async installedVersionFromProxy(
    proxy: SshClientProxy,
    layout: WorkspaceServerLayout,
    signal?: AbortSignal
  ): Promise<string | undefined> {
    const { output, status } = await readFramed(
      proxy,
      'readlink -- "$1"; s=$?',
      layout.currentLink,
      'readlink',
      { signal, timeoutMs: 10_000 }
    );
    if (status !== '0') return undefined;

    const linkTarget = output.trim();
    const version = path.posix.basename(linkTarget);
    try {
      validateWorkspaceServerVersion(version);
    } catch (error) {
      throw new WorkspaceServerInstallError(
        'install-failed',
        `The managed workspace-server current link is invalid: ${linkTarget}`,
        { cause: error }
      );
    }
    if (linkTarget !== `versions/${version}` && linkTarget !== layout.versionDirectory(version)) {
      throw new WorkspaceServerInstallError(
        'install-failed',
        `The managed workspace-server current link points outside versions/: ${linkTarget}`
      );
    }
    return version;
  }

  async availableVersion(connectionId: string, signal?: AbortSignal): Promise<string> {
    const expectedProtocolMajor = protocolMajor();
    const proxy = await this.ssh.ensureProxy(connectionId);
    const result = await proxy.execScript(
      buildWorkspaceServerChannelPointerCommand(
        this.baseUrl,
        this.releaseChannel,
        expectedProtocolMajor
      ),
      {
        signal,
        timeoutMs: 10_000,
        maxStdoutBytes: 4_096,
        maxStderrBytes: 4_096,
      }
    );
    if (result.exitCode !== 0) {
      throw new WorkspaceServerInstallError(
        'artifact-download-failed',
        `Could not resolve the workspace-server ${this.releaseChannel} channel pointer: ${
          result.stderr.trim() || `exit ${result.exitCode}`
        }`
      );
    }

    const pointer = parseChannelPointer(result.stdout, expectedProtocolMajor);
    if (!pointer.success) {
      const reason =
        pointer.error.type === 'invalid'
          ? pointer.error.reason
          : `expected protocol major ${pointer.error.expected}, received ${pointer.error.actual}`;
      throw new WorkspaceServerInstallError(
        'artifact-download-failed',
        `The workspace-server ${this.releaseChannel} channel pointer is invalid: ${reason}`
      );
    }
    return pointer.data.artifactVersion;
  }
}

export function buildWorkspaceServerChannelPointerCommand(
  baseUrl: string,
  channel: ReleaseChannel,
  expectedProtocolMajor: number
): string {
  const normalizedBaseUrl = validateInstallBaseUrl(baseUrl);
  const pointerUrl = new URL(
    channelPointerPath(channel, expectedProtocolMajor),
    ensureTrailingSlash(normalizedBaseUrl)
  );
  const quotedPointerUrl = quoteArg(pointerUrl.href, 'posix');
  const stableFallbackUrl =
    channel === 'canary'
      ? quoteArg(
          new URL(
            channelPointerPath('stable', expectedProtocolMajor),
            ensureTrailingSlash(normalizedBaseUrl)
          ).href,
          'posix'
        )
      : undefined;
  const curlCommand = stableFallbackUrl
    ? `curl -fsSL -- ${quotedPointerUrl} 2>/dev/null || curl -fsSL -- ${stableFallbackUrl}`
    : `curl -fsSL -- ${quotedPointerUrl}`;
  const wgetCommand = stableFallbackUrl
    ? `wget -qO- -- ${quotedPointerUrl} 2>/dev/null || wget -qO- -- ${stableFallbackUrl}`
    : `wget -qO- -- ${quotedPointerUrl}`;
  return `set -eu
if command -v curl >/dev/null 2>&1; then
  ${curlCommand}
elif command -v wget >/dev/null 2>&1; then
  ${wgetCommand}
else
  echo "curl or wget is required to download workspace-server metadata" >&2
  exit 41
fi`;
}

export function buildWorkspaceServerInstallCommand(baseUrl: string, version: string): string {
  const normalizedBaseUrl = validateInstallBaseUrl(baseUrl);
  const selectedVersion = validateWorkspaceServerVersion(version);
  const scriptUrl = new URL(`${selectedVersion}/install.sh`, ensureTrailingSlash(normalizedBaseUrl))
    .href;
  const quotedScriptUrl = quoteArg(scriptUrl, 'posix');
  const quotedBaseUrl = quoteArg(normalizedBaseUrl, 'posix');
  const quotedVersion = quoteArg(selectedVersion, 'posix');
  return `set -eu
install_script=\${TMPDIR:-/tmp}/emdash-workspace-server-install-$$.sh
cleanup() { rm -f -- "$install_script"; }
trap cleanup EXIT HUP INT TERM
if ! curl -fsSL --output "$install_script" -- ${quotedScriptUrl}; then
  exit 41
fi
sh "$install_script" --base-url ${quotedBaseUrl} --version ${quotedVersion}`;
}

function validateInstallBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new WorkspaceServerInstallError(
      'artifact-download-failed',
      'Workspace-server install base URL is invalid',
      { cause: error }
    );
  }
  if (!['https:', 'http:'].includes(url.protocol)) {
    throw new WorkspaceServerInstallError(
      'artifact-download-failed',
      `Unsupported workspace-server install URL protocol '${url.protocol}'`
    );
  }
  return url.href.replace(/\/$/, '');
}

function ensureTrailingSlash(value: string): string {
  return value.endsWith('/') ? value : `${value}/`;
}
