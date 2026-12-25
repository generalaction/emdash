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
import { PRODUCT_NAME } from '@core/primitives/app-identity/api/app-identity';
import { nativePathFromHost, resolveRelativePath } from '@core/primitives/desktop-runtime/api';
import {
  getAppById,
  getResolvedLabel,
  type OpenInAppConfig,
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
import { detectLegacyMsiInstall } from './legacy-msi-detector';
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

  checkLegacyMsiInstall(): Promise<boolean> {
    return detectLegacyMsiInstall({ productName: PRODUCT_NAME });
  }

  async openExternal(url: string): Promise<void> {
    if (!url || typeof url !== 'string') throw new Error('Invalid URL');
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new Error('Invalid URL format');
    }
    if (!['http:', 'https:', 'mailto:'].includes(parsedUrl.protocol)) {
      throw new Error(
        `Protocol "${parsedUrl.protocol}" is not allowed. Only http, https, and mailto URLs are permitted.`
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

    const platformConfig = appConfig.platforms[platform];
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
    appConfig: OpenInAppConfig;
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

    if (appConfig.supportsRemote) {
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
        if (process.platform === 'darwin' && attempt.file === 'open') {
          await execFileCommand(attempt.file, attempt.args);
        } else {
          await spawnDetachedCommand(attempt.file, attempt.args);
        }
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
      .map((cmd) => cmd.replace('{{path}}', () => quoted(target)))
      .join(' || ');

    if (process.platform === 'linux') {
      await runLinuxOpenCommand(command, target, label);
      return;
    }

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
  folderKeys: string[];
  runnable: string[];
  /** When the click's lookup time is up, and a promise that settles then. */
  endsAt: number;
  deadline: Promise<undefined>;
  /** Set when some folder was skipped because it did not answer. */
  incomplete: boolean;
  /** One check per PATH entry per click, shared by the app's commands. */
  probes: Map<string, Promise<boolean>>;
  /** Per drive or share, whether its first check in this click answered. */
  roots: Map<string, Promise<boolean>>;
};

/** How long one click may spend looking programs up. */
export const WINDOWS_LOOKUP_MS = 5_000;
/** How long one file call may take before its drive or share counts as not answering. */
export const WINDOWS_CALL_PATIENCE_MS = 250;
/** How long a drive or share that did not answer is skipped. */
export const WINDOWS_DEAD_ENTRY_MS = 60_000;
/** File system calls the lookup may have running and waited for. */
export const WINDOWS_LOOKUP_CALLS = 2;
/** Stuck calls up to which a call on a drive or share other than the system drive starts. */
export const WINDOWS_STUCK_CALLS = 2;
/** Stuck plus running calls, app-wide; one file system worker stays free for the app. */
export const WINDOWS_LOOKUP_WORKERS = 3;
/** How long a call on the system drive, or for the project folder's real path, may take. */
export const WINDOWS_RESERVED_PATIENCE_MS = 2_000;

/** Lookup state shared by clicks. */
export const windowsLookupState = {
  /** Drives and shares skipped until a time. */
  dead: new Map<string, number>(),
  /** Calls that did not answer in time and have not settled yet. */
  stuck: 0,
  calls: 0,
  waiting: [] as Array<() => void>,
};

const NO_ANSWER = Symbol('no answer');

/** The drive (`C:`) or share (`\\server\share`) a path is on, as a key. */
export function windowsRoot(path: string): string {
  const plain = path.replace(/^\\\\[?.]\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, '');
  const drive = /^[A-Za-z]:/.exec(plain);
  if (drive) return drive[0].toUpperCase();
  const share = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/.exec(plain);
  return (share ? `\\\\${share[1]}\\${share[2]}` : plain).toLowerCase();
}

/**
 * Runs a file system call of the lookup. Stuck plus running calls never exceed three, so one
 * file system worker always stays free; running calls are at most two, fewer while calls are
 * stuck. Reserved calls (on the Windows system drive, and the project folder's real path) start
 * while fewer than three calls are stuck and may take two seconds; a system drive call that does
 * not answer in time skips its PATH folder, not the drive, for a minute. Other calls start only
 * while fewer than two calls are stuck and may take 250 ms; one that does not answer skips its
 * drive or share for a minute. A late answer is ignored. A call that is not made, or that does
 * not answer, gives NO_ANSWER.
 */
async function lookupCall<T>(
  root: string,
  call: () => Promise<T>,
  until: number,
  lookup: WindowsLookup,
  options: { entry?: string; reserved?: boolean } = {}
) {
  const state = windowsLookupState;
  // Every waiting call checks again whether it may start.
  const wake = () => state.waiting.splice(0).forEach((go) => go());
  const system = root === windowsRoot(lookup.systemRoot);
  const reserved = system || options.reserved === true;
  // The project folder's real path neither reads nor marks the skipped drives.
  const skipKey = reserved ? options.entry : root;
  const skipped = () =>
    Date.now() >= until ||
    state.stuck >= (reserved ? WINDOWS_LOOKUP_WORKERS : WINDOWS_STUCK_CALLS) ||
    (skipKey !== undefined && (state.dead.get(skipKey) ?? 0) > Date.now());
  const full = () =>
    state.calls >= Math.max(1, WINDOWS_LOOKUP_CALLS - state.stuck) ||
    state.stuck + state.calls >= WINDOWS_LOOKUP_WORKERS;
  if (skipped()) return NO_ANSWER;
  while (full()) {
    await new Promise<void>((go) => state.waiting.push(go));
    if (skipped()) return NO_ANSWER;
  }
  state.calls++;
  let timer: NodeJS.Timeout | undefined;
  try {
    const work = call().then(
      (value) => ({ value }),
      (error: NodeJS.ErrnoException) => ({ error })
    );
    const late = new Promise<typeof NO_ANSWER>((done) => {
      const patience = reserved ? WINDOWS_RESERVED_PATIENCE_MS : WINDOWS_CALL_PATIENCE_MS;
      timer = setTimeout(done, Math.min(patience, until - Date.now()), NO_ANSWER);
    });
    const result = await Promise.race([work, late]);
    if (result === NO_ANSWER) {
      if (skipKey !== undefined) state.dead.set(skipKey, Date.now() + WINDOWS_DEAD_ENTRY_MS);
      state.stuck++;
      void work.then(() => {
        state.stuck--;
        wake();
      });
      return NO_ANSWER;
    }
    if ('error' in result) throw result.error;
    return result.value;
  } finally {
    clearTimeout(timer);
    state.calls--;
    wake();
  }
}

const answer = <T>(work: Promise<T>) => work.then((value) => ({ value }));

/**
 * The answer, or undefined if the time runs out first. An answer that arrived before the
 * deadline still counts after it, because it was wrapped when its work started.
 */
async function beforeDeadline<T>(
  answered: Promise<{ value: T }>,
  lookup: WindowsLookup,
  deadline = lookup.deadline
) {
  const result = await Promise.race([answered, deadline]);
  if (!result) lookup.incomplete = true;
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
 * Whether a candidate is a program: an existing file with a runnable extension outside the
 * project folder. An App Execution Alias (such as `wt.exe`) cannot be opened for reading, so
 * `stat` fails with EACCES or EPERM where `lstat` succeeds; such a file counts as existing, and
 * its written path is compared with the folder.
 */
async function isWindowsProgram(candidate: string, lookup: WindowsLookup, until = lookup.endsAt) {
  const key = windowsPathKey(candidate);
  if (!win32.isAbsolute(candidate) || !lookup.runnable.includes(win32.extname(key))) return false;
  const root = windowsRoot(candidate);
  const entry = { entry: windowsPathKey(win32.dirname(candidate)) };
  const info = await lookupCall(root, () => stat(candidate), until, lookup, entry).catch(
    (error: NodeJS.ErrnoException) => error
  );
  let link: Awaited<ReturnType<typeof lstat>> | typeof NO_ANSWER | undefined;
  if (info instanceof Error && ['EACCES', 'EPERM'].includes(info.code ?? '')) {
    link = await lookupCall(root, () => lstat(candidate), until, lookup, entry).catch(
      () => undefined
    );
  }
  if (info === NO_ANSWER || link === NO_ANSWER) {
    lookup.incomplete = true;
    return false;
  }
  const exists = info instanceof Error ? !!link && !link.isDirectory() : info.isFile();
  if (!exists) return false;
  const real = await lookupCall(root, () => realpath(candidate), until, lookup, entry).catch(
    () => candidate
  );
  if (real === NO_ANSWER) {
    lookup.incomplete = true;
    return false;
  }
  const keys = [candidate, real].map(windowsPathKey);
  return !keys.some((k) => lookup.folderKeys.some((f) => k === f || k.startsWith(`${f}\\`)));
}

/**
 * Whether a PATH entry is a folder that answers, checked once per click with one call. Entries on
 * the same drive or share wait for the first one's check, so a drive that does not answer costs
 * one call, and is then skipped for a minute.
 */
function probeEntry(dir: string, lookup: WindowsLookup): Promise<boolean> {
  const key = windowsPathKey(dir);
  let probe = lookup.probes.get(key);
  if (probe) return probe;
  const root = windowsRoot(dir);
  // On the system drive each folder answers for itself; elsewhere a drive's first check counts.
  const shared = root !== windowsRoot(lookup.systemRoot);
  const first = shared ? lookup.roots.get(root) : undefined;
  let answered = true;
  probe = (first ?? Promise.resolve(true)).then(async (rootAnswered) => {
    const info = rootAnswered
      ? await lookupCall(root, () => stat(dir), lookup.endsAt, lookup, { entry: key }).catch(
          () => undefined
        )
      : NO_ANSWER;
    answered = info !== NO_ANSWER;
    if (!answered) lookup.incomplete = true;
    return info !== NO_ANSWER && !!info && info.isDirectory();
  });
  if (shared && !first)
    lookup.roots.set(
      root,
      probe.then(() => answered)
    );
  lookup.probes.set(key, probe);
  return probe;
}

/**
 * The first `<entry>\<program><extension>` that is a program, in PATH order. Every entry is
 * started at once (its extensions in parallel, once the entry answers) and the answers are taken
 * in order until the deadline, so an entry that does not answer delays a later hit at most until
 * then.
 */
async function searchEntries(dirs: string[], program: string, lookup: WindowsLookup) {
  const checks = dirs.map((dir) =>
    answer(
      probeEntry(dir, lookup).then(async (alive) => {
        if (!alive) return undefined;
        const candidates = lookup.runnable.map((ext) => win32.resolve(dir, program + ext));
        const ok = await Promise.all(candidates.map((c) => isWindowsProgram(c, lookup)));
        return candidates.find((_, i) => ok[i]);
      })
    )
  );
  for (const check of checks) {
    const found = await beforeDeadline(check, lookup);
    if (found) return found;
  }
  return undefined;
}

/**
 * The program an App Paths entry registers, if it is a program. The read gets the time left, but
 * at least a second, so a slow PATH entry cannot leave it none.
 */
async function searchAppPaths(program: string, lookup: WindowsLookup) {
  const left = lookup.endsAt - Date.now();
  const until = Math.max(lookup.endsAt, Date.now() + 1_000);
  let timer: NodeJS.Timeout | undefined;
  const deadline =
    left >= 1_000
      ? lookup.deadline
      : new Promise<undefined>((done) => (timer = setTimeout(done, 1_000, undefined)));
  const checks = ['HKCU', 'HKLM'].map((root) => {
    const key = `${root}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${program}.exe`;
    return answer(
      readAppPath(key, lookup)
        .catch(() => undefined)
        .then(async (value) => {
          const path = value?.trim().replace(/^"(.*)"$/, '$1');
          return path && (await isWindowsProgram(path, lookup, until)) ? path : undefined;
        })
    );
  });
  try {
    for (const check of checks) {
      const found = await beforeDeadline(check, lookup, deadline);
      if (found) return found;
    }
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The full path of each command's program, in command order. Local PATH entries are searched for
 * every command at once. A command not found there goes on to network PATH entries and, for
 * `start`, to App Paths, but only if no earlier command was found locally: that earlier command
 * wins anyway, so an ordinary click asks no network entry and starts no extra process.
 */
function findWindowsPrograms(commands: readonly string[], lookup: WindowsLookup) {
  const dirs = (envValue(lookup.env, 'PATH', 'win32') ?? '')
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
    .map((dir) => win32.resolve(lookup.systemRoot, dir));
  const network = (dir: string) => windowsRoot(dir).startsWith('\\\\');
  const local = dirs.filter((dir) => !network(dir));
  const parsed = commands.map(parseWindowsCommand);
  const localHits = parsed.map(({ program }) => searchEntries(local, program, lookup));
  return parsed.map(({ start, program }, i) =>
    localHits[i]!.then(async (hit) => {
      if (hit) return hit;
      if ((await Promise.all(localHits.slice(0, i))).some(Boolean)) return undefined;
      const registered = start ? searchAppPaths(program, lookup) : undefined;
      return (await searchEntries(dirs.filter(network), program, lookup)) ?? (await registered);
    })
  );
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
  const runnable = (envValue(toolEnv, 'PATHEXT', 'win32') || '.COM;.EXE;.BAT;.CMD')
    .toLowerCase()
    .split(';')
    .filter(Boolean);
  const lookup: WindowsLookup = {
    env: toolEnv,
    systemRoot,
    folderKeys: [],
    runnable,
    endsAt: Date.now() + WINDOWS_LOOKUP_MS,
    deadline,
    incomplete: false,
    probes: new Map(),
    roots: new Map(),
  };
  let chosen: { command: string; program: string } | undefined;
  try {
    const real = lookupCall(windowsRoot(folder), () => realpath(folder), lookup.endsAt, lookup, {
      reserved: true,
    }).catch(() => folder);
    const realFolder = await beforeDeadline(answer(real), lookup);
    // Without the folder's real path, programs cannot be checked against it: start nothing.
    if (typeof realFolder !== 'string') {
      throw new Error(`Could not look for ${label} in time; some PATH folders did not respond.`);
    }
    lookup.folderKeys = [folder, realFolder].map(windowsPathKey);
    // The first command in order whose program is found wins: an earlier command is waited for
    // until it answers or the time is up, and each lookup ends by the deadline on its own.
    const lookups = findWindowsPrograms(usable, lookup).map((found) =>
      found.catch(() => undefined)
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
    if (lookup.incomplete) {
      throw new Error(`Could not look for ${label} in time; some PATH folders did not respond.`);
    }
    const why = `${missing.join(', ')} not found`;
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

function runLinuxOpenCommand(command: string, target: string, label: string): Promise<void> {
  return new Promise((resolveLaunch, reject) => {
    const child = spawn(command, {
      cwd: target,
      env: buildExternalToolEnv(),
      detached: true,
      shell: true,
      stdio: 'ignore',
    });
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      callback();
    };
    const earlyExit = setTimeout(() => {
      finish(() => {
        child.unref();
        resolveLaunch();
      });
    }, WINDOWS_EARLY_EXIT_MS);
    child.once('error', (error) => {
      clearTimeout(earlyExit);
      finish(() => reject(error));
    });
    child.once('exit', (code) => {
      clearTimeout(earlyExit);
      if (code === 0) {
        finish(resolveLaunch);
      } else {
        finish(() => reject(new Error(`${label} could not be started (exit code ${code}).`)));
      }
    });
  });
}
