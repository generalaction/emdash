import { exec, execFile, spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { extname, join, resolve, sep, win32 } from 'node:path';
import type { HostRef } from '@emdash/core/primitives/host/api';
import { parsePortableRelativePath, type HostFileRef } from '@emdash/core/primitives/path/api';
import type { FsError } from '@emdash/core/runtimes/files/api';
import { err, ok, type Result } from '@emdash/shared';
import type { Disposable } from '@emdash/shared/concurrency';
import { eq } from 'drizzle-orm';
import { app, clipboard, dialog, Menu, shell } from 'electron';
import { nativePathFromHost, resolveRelativePath } from '@core/primitives/desktop-runtime/api';
import {
  getAppById,
  getResolvedLabel,
  type OpenInAppId,
  type PlatformConfig,
  type PlatformKey,
} from '@core/primitives/open-in-apps/api/open-in-apps';
import { sshConnections } from '@core/services/app-db/node/schema';
import { getAppDb } from '@main/db/instance';
import type { createDesktopWorkspaceRuntimeAcquirer } from '@main/gateway/workspace-runtime';
import {
  buildRemoteEditorUrl,
  buildRemoteSshCommand,
  buildRemoteTerminalExecArgs,
} from '@main/host/remoteOpenIn';
import { getMainWindow } from '@main/host/window';
import { buildExternalToolEnv } from '@main/lib/childProcessEnv';
import { log } from '@main/lib/logger';
import { envValue, lookupAppPath } from './app-path-lookup';
import { createInstalledAppDetector } from './installed-apps';
import {
  escapeAppleScriptString,
  execFileCommand,
  listInstalledFontsAll,
  resolveAppVersion,
  spawnDetachedCommand,
} from './utils';

const FONT_CACHE_TTL_MS = 5 * 60 * 1_000;
const MAX_AUDIO_FILE_BYTES = 20 * 1024 * 1024;

const AUDIO_MIME_TYPES: Record<string, string> = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

type RemoteTerminalLaunchAttempt = {
  file: string;
  args: string[];
};

type TerminalContextMenuEvent = {
  type: 'terminal-context-menu-action';
  requestId: string;
  action: 'paste' | 'select-all' | 'clear';
};

type WorkspaceRuntimeAcquirer = ReturnType<typeof createDesktopWorkspaceRuntimeAcquirer>;

type ShowWorkspaceItemInFolderError =
  | FsError
  | {
      type: 'not_found';
      entity: 'workspace';
      workspaceId: string;
      message: string;
    }
  | {
      type: 'unsupported_host';
      host: HostRef;
      message: string;
    };

class AppService implements Disposable {
  private readonly appLookupLifetime = new AbortController();
  private readonly installedAppDetector = createInstalledAppDetector();
  private cachedAppVersion: string | null = null;
  private cachedAppVersionPromise: Promise<string> | null = null;
  private cachedInstalledFonts: { fonts: string[]; fetchedAt: number } | null = null;
  private emitHostEvent: (event: TerminalContextMenuEvent) => void = () => {};
  private acquireWorkspaceRuntime: WorkspaceRuntimeAcquirer | undefined;

  initialize(options: {
    acquireWorkspaceRuntime: WorkspaceRuntimeAcquirer;
    emitHostEvent(event: TerminalContextMenuEvent): void;
  }): void {
    this.acquireWorkspaceRuntime = options.acquireWorkspaceRuntime;
    this.emitHostEvent = options.emitHostEvent;
    void this.getCachedAppVersion();
  }

  dispose(): void {
    this.appLookupLifetime.abort();
    this.installedAppDetector.dispose();
  }

  getCachedAppVersion(): Promise<string> {
    if (this.cachedAppVersion) return Promise.resolve(this.cachedAppVersion);
    if (!this.cachedAppVersionPromise) {
      this.cachedAppVersionPromise = resolveAppVersion().then((version) => {
        this.cachedAppVersion = version;
        return version;
      });
    }
    return this.cachedAppVersionPromise;
  }

  async listInstalledFonts(
    refresh?: boolean
  ): Promise<{ fonts: string[]; cached: boolean; error?: string }> {
    const now = Date.now();
    if (
      !refresh &&
      this.cachedInstalledFonts &&
      now - this.cachedInstalledFonts.fetchedAt < FONT_CACHE_TTL_MS
    ) {
      return { fonts: this.cachedInstalledFonts.fonts, cached: true };
    }
    try {
      const fonts = await listInstalledFontsAll();
      this.cachedInstalledFonts = { fonts, fetchedAt: now };
      return { fonts, cached: false };
    } catch (error) {
      return {
        fonts: this.cachedInstalledFonts?.fonts ?? [],
        cached: Boolean(this.cachedInstalledFonts),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  checkInstalledApps() {
    return this.installedAppDetector.check();
  }

  async openExternal(url: string): Promise<void> {
    if (!url || typeof url !== 'string') throw new Error('Invalid URL');
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error('Invalid URL format');
    }
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
      throw new Error(
        `Protocol "${parsedUrl.protocol}" is not allowed. Only http and https URLs are permitted.`
      );
    }
    await shell.openExternal(url);
  }

  async openPath(ref: HostFileRef): Promise<void> {
    if (ref.host.type !== 'local') {
      throw new Error('Default applications are only available for local files');
    }
    const realPath = await realpath(nativePathFromHost(ref.path));
    const errorMessage = await shell.openPath(realPath);
    if (errorMessage) throw new Error(errorMessage);
  }

  async showWorkspaceItemInFolder(args: {
    workspaceId: string;
    relativePath: string;
  }): Promise<Result<void, ShowWorkspaceItemInFolderError>> {
    const acquireWorkspaceRuntime = this.acquireWorkspaceRuntime;
    if (!acquireWorkspaceRuntime) throw new Error('App service has not been initialized');
    const workspace = await acquireWorkspaceRuntime(args.workspaceId);
    if (!workspace) {
      return err({
        type: 'not_found',
        entity: 'workspace',
        workspaceId: args.workspaceId,
        message: `Workspace not found: ${args.workspaceId}`,
      });
    }
    if (workspace.identity.host.type !== 'local') {
      return err({
        type: 'unsupported_host',
        host: workspace.identity.host,
        message: 'Show in file manager is only available for local workspaces',
      });
    }

    const relativePath = parsePortableRelativePath(args.relativePath, {
      unicodeNormalization: 'preserve',
    });
    if (!relativePath.success) {
      return err({
        type: 'invalid-path',
        path: args.relativePath,
        message: relativePath.error.message,
      });
    }

    const resolved = await workspace.files.client.fs.realPath({
      path: resolveRelativePath(workspace.files.root, relativePath.data),
    });
    if (!resolved.success) return resolved;

    shell.showItemInFolder(nativePathFromHost(resolved.data.path));
    return ok();
  }

  clipboardWriteText(text: string): void {
    if (typeof text !== 'string') throw new Error('Invalid clipboard text');
    clipboard.writeText(text);
  }

  showTerminalContextMenu(args: {
    requestId: string;
    selectionText?: string | null;
    linkText?: string | null;
    x: number;
    y: number;
  }): void {
    if (!args.requestId || typeof args.requestId !== 'string') {
      throw new Error('Invalid context menu request');
    }
    const selectionText = args.selectionText ?? '';
    const linkText = args.linkText?.trim() ?? '';
    const hasSelection = selectionText.length > 0;
    const hasLink = linkText.length > 0;
    const emitAction = (action: 'paste' | 'select-all' | 'clear') => {
      this.emitHostEvent({
        type: 'terminal-context-menu-action',
        requestId: args.requestId,
        action,
      });
    };
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: 'Copy',
        accelerator: 'CmdOrCtrl+C',
        enabled: hasSelection,
        click: () => clipboard.writeText(selectionText),
      },
      ...(hasLink
        ? [
            {
              label: 'Copy Link',
              click: () => clipboard.writeText(linkText),
            },
          ]
        : []),
      {
        label: 'Paste',
        accelerator: 'CmdOrCtrl+V',
        click: () => emitAction('paste'),
      },
      { type: 'separator' },
      {
        label: 'Select All',
        accelerator: 'CmdOrCtrl+A',
        click: () => emitAction('select-all'),
      },
      {
        label: 'Clear',
        click: () => emitAction('clear'),
      },
    ];

    Menu.buildFromTemplate(template).popup({
      window: getMainWindow() ?? undefined,
      x: Math.round(args.x),
      y: Math.round(args.y),
    });
  }

  quit(): void {
    app.quit();
  }

  minimizeWindow(): void {
    getMainWindow()?.minimize();
  }

  toggleMaximizeWindow(): void {
    const win = getMainWindow();
    if (!win) return;
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  }

  closeWindow(): void {
    getMainWindow()?.close();
  }

  isWindowMaximized(): boolean {
    return getMainWindow()?.isMaximized() ?? false;
  }

  async openIn(args: {
    app: OpenInAppId;
    path: string;
    isRemote?: boolean;
    sshConnectionId?: string | null;
  }): Promise<void> {
    const started = Date.now();
    const fields = {
      appId: args.app,
      platform: process.platform,
      isRemote: args.isRemote ?? false,
    };
    log.info('[open-in] Launch requested', fields);
    try {
      await this.performOpenIn(args);
      log.info('[open-in] Launch completed', { ...fields, elapsedMs: Date.now() - started });
    } catch (error) {
      log.warn('[open-in] Launch failed', {
        ...fields,
        elapsedMs: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
        code: error instanceof Error && 'code' in error ? error.code : undefined,
      });
      throw error;
    }
  }

  private async performOpenIn(args: {
    app: OpenInAppId;
    path: string;
    isRemote?: boolean;
    sshConnectionId?: string | null;
  }): Promise<void> {
    const { path: target, app: appId, isRemote = false, sshConnectionId } = args;

    if (!target || typeof target !== 'string' || !appId) {
      throw new Error('Invalid arguments');
    }

    const platform = process.platform as PlatformKey;
    const appConfig = getAppById(appId);
    if (!appConfig) throw new Error('Invalid app ID');

    const platformConfig = appConfig.platforms?.[platform];
    const label = getResolvedLabel(appConfig, platform);

    if (!platformConfig && !appConfig.alwaysAvailable) {
      throw new Error(`${label} is not available on this platform.`);
    }

    if (isRemote && sshConnectionId) {
      await this.openInRemote({ appId, appConfig, label, target, platform, sshConnectionId });
      return;
    }

    await this.openInLocal({ appId, label, target, platformConfig });
  }

  private async openInRemote(args: {
    appId: OpenInAppId;
    appConfig: ReturnType<typeof getAppById>;
    label: string;
    target: string;
    platform: PlatformKey;
    sshConnectionId: string;
  }): Promise<void> {
    const { appId, appConfig, label, target, platform, sshConnectionId } = args;

    const [connection] = await getAppDb()
      .select()
      .from(sshConnections)
      .where(eq(sshConnections.id, sshConnectionId))
      .limit(1);

    if (!connection) throw new Error('SSH connection not found');

    const { host, username, port } = connection;

    if (appId === 'vscode' || appId === 'vscodium' || appId === 'cursor' || appId === 'zed') {
      await shell.openExternal(buildRemoteEditorUrl(appId, host, username, target, port));
      return;
    }

    if ((appId === 'terminal' || appId === 'iterm2') && platform === 'darwin') {
      const sshCommand = buildRemoteSshCommand({ host, username, port, targetPath: target });
      const escapedCommand = escapeAppleScriptString(sshCommand);
      const appName = appId === 'terminal' ? 'Terminal' : 'iTerm';
      const script =
        appId === 'terminal'
          ? `tell application "${appName}" to do script "${escapedCommand}"`
          : `tell application "${appName}" to create window with default profile command "${escapedCommand}"`;
      await execFileCommand('osascript', [
        '-e',
        script,
        '-e',
        `tell application "${appName}" to activate`,
      ]);
      return;
    }

    if (appId === 'warp' && platform === 'darwin') {
      const sshCommand = buildRemoteSshCommand({ host, username, port, targetPath: target });
      await shell.openExternal(`warp://action/new_window?cmd=${encodeURIComponent(sshCommand)}`);
      return;
    }

    if (appId === 'ghostty') {
      const remoteExecArgs = buildRemoteTerminalExecArgs({
        host,
        username,
        port,
        targetPath: target,
      });
      const attempts =
        platform === 'darwin'
          ? [
              {
                file: 'open',
                args: ['-n', '-b', 'com.mitchellh.ghostty', '--args', '-e', ...remoteExecArgs],
              },
              { file: 'open', args: ['-na', 'Ghostty', '--args', '-e', ...remoteExecArgs] },
              { file: 'ghostty', args: ['-e', ...remoteExecArgs] },
            ]
          : [{ file: 'ghostty', args: ['-e', ...remoteExecArgs] }];

      await this.launchRemoteTerminal('Ghostty', attempts);
      return;
    }

    if (appId === 'kitty') {
      const remoteExecArgs = buildRemoteTerminalExecArgs({
        host,
        username,
        port,
        targetPath: target,
      });
      const attempts =
        platform === 'darwin'
          ? [
              {
                file: 'open',
                args: ['-n', '-b', 'net.kovidgoyal.kitty', '--args', ...remoteExecArgs],
              },
              { file: 'open', args: ['-na', 'kitty', '--args', ...remoteExecArgs] },
              { file: 'kitty', args: remoteExecArgs },
            ]
          : [{ file: 'kitty', args: remoteExecArgs }];

      await this.launchRemoteTerminal('Kitty', attempts);
      return;
    }

    if (appId === 'alacritty') {
      const remoteExecArgs = buildRemoteTerminalExecArgs({
        host,
        username,
        port,
        targetPath: target,
      });
      const attempts =
        platform === 'darwin'
          ? [
              {
                file: 'open',
                args: ['-n', '-b', 'org.alacritty', '--args', '-e', ...remoteExecArgs],
              },
              { file: 'open', args: ['-na', 'Alacritty', '--args', '-e', ...remoteExecArgs] },
              { file: 'alacritty', args: ['-e', ...remoteExecArgs] },
            ]
          : [{ file: 'alacritty', args: ['-e', ...remoteExecArgs] }];

      await this.launchRemoteTerminal('Alacritty', attempts);
      return;
    }

    if (appId === 'kaku') {
      const remoteExecArgs = buildRemoteTerminalExecArgs({
        host,
        username,
        port,
        targetPath: target,
      });
      const attempts =
        platform === 'darwin'
          ? [
              { file: 'open', args: ['-na', 'Kaku', '--args', 'start', '--', ...remoteExecArgs] },
              { file: 'kaku', args: ['start', '--', ...remoteExecArgs] },
            ]
          : [{ file: 'kaku', args: ['start', '--', ...remoteExecArgs] }];

      await this.launchRemoteTerminal('Kaku', attempts);
      return;
    }

    if (appConfig?.supportsRemote) {
      throw new Error(`Remote SSH not yet implemented for ${label}`);
    }
  }

  private async launchRemoteTerminal(
    label: string,
    attempts: RemoteTerminalLaunchAttempt[]
  ): Promise<void> {
    let lastError: unknown = null;
    for (const attempt of attempts) {
      try {
        await execFileCommand(attempt.file, attempt.args);
        return;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError instanceof Error) throw lastError;
    throw new Error(`Unable to launch ${label}`);
  }

  private async openInLocal(args: {
    appId: OpenInAppId;
    label: string;
    target: string;
    platformConfig: PlatformConfig | undefined;
  }): Promise<void> {
    const { appId, label, target, platformConfig } = args;

    if (appId === 'finder') {
      const errorMessage = await shell.openPath(target);
      if (errorMessage) throw new Error(errorMessage);
      return;
    }

    if (platformConfig?.winVswhere || platformConfig?.mdfindQuery) {
      const found = await lookupAppPath(
        platformConfig,
        process.platform as PlatformKey,
        buildExternalToolEnv(),
        this.appLookupLifetime.signal
      );
      this.appLookupLifetime.signal.throwIfAborted();
      if (found.status === 'detected') {
        if (process.platform === 'win32') {
          await spawnDetachedCommand(found.path, [target]);
          return;
        }
        try {
          await execFileCommand('/usr/bin/open', ['-a', found.path, target]);
          return;
        } catch {}
      }
      // Fall through to the configured CLI or app-name launch fallback.
    }

    if (platformConfig?.openUrls) {
      for (const urlTemplate of platformConfig.openUrls) {
        const url = urlTemplate
          .replace('{{path_url}}', encodeURIComponent(target))
          .replace('{{path}}', () => target);
        try {
          await shell.openExternal(url);
          return;
        } catch {
          // try next URL
        }
      }
      throw new Error(
        `${label} is not installed or its URI scheme is not registered on this platform.`
      );
    }

    const commands: string[] = platformConfig?.openCommands ?? [];
    if (commands.length === 0) throw new Error('Unsupported platform or app');

    if (process.platform === 'win32') {
      await runWindowsOpenCommand(commands, target, label);
      return;
    }

    const quoted = (p: string) => `'${p.replace(/'/g, "'\\''")}'`;
    const command = commands
      // Replacer functions insert the folder name as is; a replacement string would give `$`
      // sequences in it a special meaning.
      .map((cmd) =>
        cmd.replace('{{path}}', () => quoted(target)).replace('{{path_raw}}', () => target)
      )
      .join(' || ');

    await new Promise<void>((resolve, reject) => {
      exec(command, { cwd: target, env: buildExternalToolEnv() }, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
  }

  async openSelectDirectoryDialog(args: {
    title: string;
    message: string;
    defaultPath?: string;
  }): Promise<string | undefined> {
    const result = await dialog.showOpenDialog(getMainWindow()!, {
      title: args.title,
      // `createDirectory` adds the New Folder button on macOS; other platforms always offer it.
      properties: ['openDirectory', 'createDirectory'],
      message: args.message,
      defaultPath: args.defaultPath,
    });
    if (result.canceled) return undefined;
    return result.filePaths[0];
  }

  async openSelectAudioFileDialog(args: {
    title: string;
    message: string;
  }): Promise<string | undefined> {
    const result = await dialog.showOpenDialog(getMainWindow()!, {
      title: args.title,
      properties: ['openFile'],
      message: args.message,
      filters: [
        {
          name: 'Audio',
          extensions: ['aac', 'flac', 'm4a', 'mp3', 'oga', 'ogg', 'opus', 'wav', 'webm'],
        },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (result.canceled) return undefined;
    return result.filePaths[0];
  }

  async saveTextFile(args: {
    title: string;
    defaultPath: string;
    content: string;
  }): Promise<string | undefined> {
    const result = await dialog.showSaveDialog(getMainWindow()!, {
      title: args.title,
      defaultPath: args.defaultPath,
      filters: [
        { name: 'JSON', extensions: ['json'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePath) return undefined;
    await writeFile(result.filePath, args.content, 'utf8');
    return result.filePath;
  }

  async readAudioFileDataUrl(filePath: string): Promise<string> {
    if (!filePath || typeof filePath !== 'string') throw new Error('Invalid audio path');

    const resolvedPath = await realpath(resolve(filePath));
    const resolvedHome = resolve(homedir());
    const homePrefix = resolvedHome.endsWith(sep) ? resolvedHome : `${resolvedHome}${sep}`;
    if (!resolvedPath.startsWith(homePrefix) && resolvedPath !== resolvedHome) {
      throw new Error('Audio file must be located within the user home directory');
    }

    const extension = extname(filePath).toLowerCase();
    const mimeType = AUDIO_MIME_TYPES[extension];
    if (!mimeType) throw new Error('Unsupported audio file type');

    const fileStat = await stat(resolvedPath);
    if (!fileStat.isFile()) throw new Error('Audio path is not a file');
    if (fileStat.size > MAX_AUDIO_FILE_BYTES) throw new Error('Audio file is larger than 20 MB');

    const file = await readFile(resolvedPath);
    return `data:${mimeType};base64,${file.toString('base64')}`;
  }
}

export const appService = new AppService();

/** Environment variable through which a Windows open command receives the folder. */
export const OPEN_IN_PATH_ENV = 'EMDASH_OPEN_IN_PATH';
/** Environment variable through which a Windows open command receives the program to start. */
export const OPEN_IN_PROGRAM_ENV = 'EMDASH_OPEN_IN_PROGRAM';
const FOLDER_REFERENCE = /\{\{path(?:_raw)?\}\}/;
/** How long a launch may still fail at once before it counts as started. */
export const WINDOWS_EARLY_EXIT_MS = 400;

/** The program a Windows open command starts, whether it starts it with `start`, and the rest. */
export function parseWindowsCommand(command: string) {
  const match = /^(start\s+(?:""\s+)?)?(\S+)(.*)$/is.exec(command.trim());
  return { start: Boolean(match?.[1]), program: match?.[2] ?? '', rest: match?.[3] ?? '' };
}

/** The folder as passed to the program: no trailing backslash, a drive root as `X:\.`. */
export function windowsFolder(target: string): { folder: string; network: boolean } {
  if (/["\r\n]/.test(target)) throw new Error('Invalid folder path');
  // A trailing backslash would escape the closing quote for most Windows programs.
  const trimmed = target.replace(/\\+$/, '');
  // A drive root keeps `X:\.`; an extended-length drive root needs no `\\?\` prefix.
  const drive = /^(?:\\\\\?\\)?([A-Za-z]:)$/.exec(trimmed);
  const folder = drive ? `${drive[1]}\\.` : trimmed === '' ? '\\.' : trimmed;
  return { folder, network: /^\\\\(?!\?\\[A-Za-z]:)/.test(folder) };
}

/**
 * Windows: neither the folder nor the program's path appears in the command text. `cmd` reads
 * both from environment variables, referenced inside double quotes, and expands them once
 * before parsing the line, so characters such as `&`, `|`, `<`, `>`, `^` and `%` in them are
 * passed on as they are. Delayed expansion is turned off so `!` is literal too. The program is
 * always started by its full path. A command that does not take the folder as an argument
 * gets it as the started program's directory through `start /D`.
 */
export function buildWindowsOpenCommand(command: string): { file: string; args: string[] } {
  const { start, program, rest } = parseWindowsCommand(command);
  const usesFolder = FOLDER_REFERENCE.test(command);
  const line = (
    start || !usesFolder
      ? `start ""${usesFolder ? '' : ` /D "%${OPEN_IN_PATH_ENV}%"`} "%${OPEN_IN_PROGRAM_ENV}%"${rest}`
      : `"%${OPEN_IN_PROGRAM_ENV}%"${rest}`
  )
    .replace('{{path}}', `"%${OPEN_IN_PATH_ENV}%"`)
    .replace('{{path_raw}}', `%${OPEN_IN_PATH_ENV}%`);
  if (!program) throw new Error('Unsupported platform or app');
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${line}"`],
  };
}

/** A path compared case-insensitively, without `\\?\` prefix or trailing backslash. */
function windowsPathKey(value: string): string {
  return win32
    .resolve(value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[A-Za-z]:)/, ''))
    .replace(/\\+$/, '')
    .toLowerCase();
}

type WindowsLookup = {
  env: NodeJS.ProcessEnv;
  systemRoot: string;
  folder: string;
  /** Settles when the time for one click's lookup is up; `timedOut` then records a skip. */
  deadline: Promise<undefined>;
  timedOut: boolean;
};

/** How long one click may spend looking programs up. */
export const WINDOWS_LOOKUP_MS = 5_000;

const answer = <T>(work: Promise<T>) => work.then((value) => ({ value }));

/**
 * The answer, or undefined if the click's lookup time runs out first. An answer that arrived
 * before the deadline still counts after it, because it was wrapped when its work started.
 */
async function beforeDeadline<T>(answered: Promise<{ value: T }>, lookup: WindowsLookup) {
  const result = await Promise.race([answered, lookup.deadline]);
  if (!result) lookup.timedOut = true;
  return result?.value;
}

function runSystemTool(file: string, args: string[], lookup: WindowsLookup) {
  return new Promise<boolean>((resolveRun) => {
    execFile(
      win32.join(lookup.systemRoot, 'System32', file),
      args,
      { cwd: lookup.systemRoot, env: lookup.env, timeout: 10_000, windowsHide: true },
      (error) => resolveRun(!error)
    );
  });
}

/**
 * The default value of an App Paths key. `reg export` writes UTF-16 text, so a path with any
 * letters reads back exactly, unlike console output, which uses the console's code page.
 */
async function readAppPath(key: string, lookup: WindowsLookup): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), 'emdash-app-path-'));
  try {
    const file = join(dir, 'key.reg');
    if (!(await runSystemTool('reg.exe', ['export', key, file, '/y'], lookup))) return undefined;
    const data = await readFile(file);
    if (data.length > 64 * 1024) return undefined;
    // Only the key's own section: subkeys follow under their own `[...]` headers.
    const text = data.toString('utf16le').split(/\r?\n\[/)[1] ?? '';
    const plain = /^@="((?:[^"\\]|\\.)*)"/m.exec(text);
    if (plain) return plain[1]!.replace(/\\(.)/g, '$1');
    // REG_EXPAND_SZ is written as UTF-16LE bytes, possibly over several lines.
    const bytes = /^@=hex\(2\):([0-9a-f,\\\s]*)/im.exec(text)?.[1]?.match(/[0-9a-f]{2}/gi);
    if (!bytes) return undefined;
    return Buffer.from(bytes.map((byte) => parseInt(byte, 16)))
      .toString('utf16le')
      .replace(/\0+$/, '')
      .replace(/%([^%]+)%/g, (all, name: string) => envValue(lookup.env, name, 'win32') ?? all);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The full path of the program a command starts: the first `<PATH entry>\<program><PATHEXT
 * extension>` that exists, and for `start` also the App Paths entry. Only an existing file with a
 * runnable extension outside the project folder is accepted. An App Execution Alias (such as
 * `wt.exe`) cannot be opened for reading, so `stat` fails with EACCES or EPERM where `lstat`
 * succeeds; such a file counts as existing, and its written path is compared with the folder.
 */
async function findWindowsProgram(command: string, lookup: WindowsLookup) {
  const { start, program } = parseWindowsCommand(command);
  const runnable = (envValue(lookup.env, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD')
    .toLowerCase()
    .split(';')
    .filter(Boolean);
  const real = realpath(lookup.folder).catch(() => lookup.folder);
  const folder = [lookup.folder, (await beforeDeadline(answer(real), lookup)) ?? lookup.folder];
  const folderKeys = folder.map(windowsPathKey);
  const accept = async (candidate: string) => {
    const key = windowsPathKey(candidate);
    if (!win32.isAbsolute(candidate) || !runnable.includes(win32.extname(key))) return false;
    const exists = await stat(candidate).then(
      (info) => info.isFile(),
      (error: NodeJS.ErrnoException) =>
        ['EACCES', 'EPERM'].includes(error.code ?? '') &&
        lstat(candidate).then(
          (info) => !info.isDirectory(),
          () => false
        )
    );
    if (!exists) return false;
    const keys = [candidate, await realpath(candidate).catch(() => candidate)].map(windowsPathKey);
    return !keys.some((k) => folderKeys.some((f) => k === f || k.startsWith(`${f}\\`)));
  };
  // App Paths answers are started now, with the PATH search, so a slow PATH entry cannot use up
  // their time; they are used only if PATH has no match.
  const registered = (start ? ['HKCU', 'HKLM'] : []).map((root) => {
    const key = `${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${program}.exe`;
    return answer(
      readAppPath(key, lookup)
        .catch(() => undefined)
        .then(async (value) => {
          const path = value?.trim().replace(/^"(.*)"$/, '$1');
          return path && (await accept(path)) ? path : undefined;
        })
    );
  });
  const dirs = (envValue(lookup.env, 'PATH', 'win32') ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  // Local entries first, then network ones, so an unreachable share is not asked until the
  // local entries have answered. Within each group, every entry is checked at once (all its
  // extensions in parallel) and the answers are taken in PATH order until the deadline.
  const network = (dir: string) => /^[\\/]{2}/.test(dir);
  for (const group of [dirs.filter((dir) => !network(dir)), dirs.filter(network)]) {
    const checks = group.map((dir) => {
      const candidates = runnable.map((ext) =>
        win32.resolve(lookup.systemRoot, dir, program + ext)
      );
      const ok = Promise.all(candidates.map(accept));
      return answer(ok.then((found) => candidates.find((_, i) => found[i])));
    });
    for (const check of checks) {
      const found = await beforeDeadline(check, lookup);
      if (found) return found;
    }
  }
  for (const check of registered) {
    const found = await beforeDeadline(check, lookup);
    if (found) return found;
  }
  return undefined;
}

/**
 * Starts the first of the app's commands whose program Windows finds outside the project
 * folder, by its full path, from the Windows directory. The call settles when cmd exits within
 * a moment, or else once it is still running: an app started directly keeps cmd running until
 * it closes.
 */
async function runWindowsOpenCommand(
  commands: readonly string[],
  target: string,
  label: string
): Promise<void> {
  const { folder, network } = windowsFolder(target);
  // cmd cannot use a network folder as a program's directory, so a command that does not take
  // the folder as an argument is left out for one.
  const usable = network ? commands.filter((cmd) => FOLDER_REFERENCE.test(cmd)) : commands;
  if (usable.length === 0) throw new Error(`${label} cannot open a network folder on Windows.`);
  const isFolder = await stat(target).then(
    (info) => info.isDirectory(),
    () => false
  );
  if (!isFolder) throw new Error(`${label} cannot open the folder: folder not found.`);

  const toolEnv = buildExternalToolEnv();
  const systemRoot = envValue(toolEnv, 'SystemRoot', 'win32') || 'C:\\Windows';
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<undefined>((done) => {
    timer = setTimeout(done, WINDOWS_LOOKUP_MS, undefined);
  });
  const lookup: WindowsLookup = { env: toolEnv, systemRoot, folder, deadline, timedOut: false };
  let chosen: { command: string; program: string } | undefined;
  try {
    // Every command is looked up at once. The first command in order whose program is found
    // wins: an earlier command is waited for until it answers or the time is up, and each
    // lookup ends by the deadline on its own.
    const lookups = usable.map((command) =>
      findWindowsProgram(command, lookup).catch(() => undefined)
    );
    for (const [i, found] of lookups.entries()) {
      const program = await found;
      if (program) {
        chosen = { command: usable[i]!, program };
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  if (!chosen) {
    const missing = [...new Set(usable.map((cmd) => parseWindowsCommand(cmd).program))];
    const why = lookup.timedOut ? 'the search timed out' : `${missing.join(', ')} not found`;
    throw new Error(
      usable.length < commands.length
        ? `${label} could not open the network folder (${why}).`
        : `${label} is not installed (${why}).`
    );
  }
  const launch = buildWindowsOpenCommand(chosen.command);
  await new Promise<void>((resolveLaunch, reject) => {
    // No pipes and no console window: the app would inherit the pipes and keep them open.
    const child = spawn(launch.file, launch.args, {
      cwd: systemRoot,
      env: {
        ...toolEnv,
        [OPEN_IN_PATH_ENV]: folder,
        [OPEN_IN_PROGRAM_ENV]: chosen.program,
        // cmd leaves its current directory out of program search.
        NoDefaultCurrentDirectoryInExePath: '1',
      },
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('spawn', () => {
      const started = setTimeout(() => {
        child.unref();
        resolveLaunch();
      }, WINDOWS_EARLY_EXIT_MS);
      child.once('exit', (code) => {
        clearTimeout(started);
        if (code === 0) resolveLaunch();
        else reject(new Error(`${label} could not be started (exit code ${code}).`));
      });
    });
  });
}
