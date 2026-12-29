import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AfterPackContext } from 'electron-builder';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  notarizeAndStapleApp,
  notarizeAndStapleDmg,
  resolveAppleApiCredentials,
  signedAppPath,
  verifyMacReleaseArtifacts,
} from './mac-notarize.ts';

// Built at runtime so that secret scanners do not mistake the fixture for a real key.
const INLINE_KEY = ['-----BEGIN', 'PRIVATE KEY-----\nfixture\n-----END', 'PRIVATE KEY-----\n'].join(
  ' '
);
const IDS = { APPLE_API_KEY_ID: 'key-id', APPLE_API_ISSUER: 'issuer' };
const CREDENTIALS = {
  appleApiKey: '/keys/key.p8',
  appleApiKeyId: 'key-id',
  appleApiIssuer: 'issuer',
};

let root: string;
let temp: string;
let releaseDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'emdash-mac-notarize-'));
  temp = join(root, 'tmp');
  releaseDir = join(root, 'release');
  mkdirSync(temp);
  mkdirSync(releaseDir);
  // os.tmpdir() reads these, so each test can check for leftover files.
  for (const name of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, temp);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('resolveAppleApiCredentials', () => {
  it.each(['APPLE_API_KEY', 'APPLE_API_KEY_CONTENT'])(
    'writes inline %s content to a private file until cleanup',
    (name) => {
      const exitListeners = process.listenerCount('exit');
      const { credentials, cleanup } = resolveAppleApiCredentials({ ...IDS, [name]: INLINE_KEY });

      expect(credentials).toMatchObject({ appleApiKeyId: 'key-id', appleApiIssuer: 'issuer' });
      expect(dirname(dirname(credentials.appleApiKey))).toBe(temp);
      expect(readFileSync(credentials.appleApiKey, 'utf8')).toBe(INLINE_KEY);
      if (process.platform !== 'win32') {
        expect(statSync(credentials.appleApiKey).mode & 0o777).toBe(0o600);
      }

      cleanup();
      cleanup();
      expect(readdirSync(temp)).toEqual([]);
      expect(process.listenerCount('exit')).toBe(exitListeners);
    }
  );

  it('removes the key file when the process exits without cleanup', () => {
    const before = process.listeners('exit');
    resolveAppleApiCredentials({ ...IDS, APPLE_API_KEY_CONTENT: INLINE_KEY });
    expect(readdirSync(temp)).toHaveLength(1);

    const added = process.listeners('exit').filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    added[0].call(process, 1);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('passes a key file path through and never deletes it', () => {
    const file = join(root, 'key.p8');
    writeFileSync(file, INLINE_KEY);
    const { credentials, cleanup } = resolveAppleApiCredentials({ ...IDS, APPLE_API_KEY: file });

    expect(credentials.appleApiKey).toBe(file);
    cleanup();
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('falls back to the key content when APPLE_API_KEY is empty', () => {
    const { credentials, cleanup } = resolveAppleApiCredentials({
      ...IDS,
      APPLE_API_KEY: '',
      APPLE_API_KEY_CONTENT: INLINE_KEY,
    });
    expect(readFileSync(credentials.appleApiKey, 'utf8')).toBe(INLINE_KEY);
    cleanup();
  });

  it.each([
    ['APPLE_API_KEY_CONTENT', 'APPLE_API_KEY or APPLE_API_KEY_CONTENT'],
    ['APPLE_API_KEY_ID', 'APPLE_API_KEY_ID'],
    ['APPLE_API_ISSUER', 'APPLE_API_ISSUER'],
  ])('fails without writing a key when %s is missing or empty', (name, reported) => {
    const env = { ...IDS, APPLE_API_KEY_CONTENT: INLINE_KEY };
    for (const value of [undefined, '']) {
      expect(() => resolveAppleApiCredentials({ ...env, [name]: value })).toThrow(
        `missing ${reported}`
      );
    }
    expect(readdirSync(temp)).toEqual([]);
  });

  it('does not reveal a value that is neither a key nor a file', () => {
    let message = '';
    try {
      resolveAppleApiCredentials({ ...IDS, APPLE_API_KEY: 'malformed-secret' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain('neither a key nor an existing file');
    expect(message).not.toContain('malformed-secret');
  });
});

describe('signedAppPath', () => {
  it.each(['Emdash', 'Emdash Canary'])('locates %s.app in the packaging output', (product) => {
    const context = {
      appOutDir: join(root, 'mac-arm64'),
      packager: { appInfo: { productFilename: product } },
    } as AfterPackContext;
    expect(signedAppPath(context)).toBe(join(root, 'mac-arm64', `${product}.app`));
  });
});

describe.each([
  ['notarizeAndStapleApp', notarizeAndStapleApp, 'Emdash Canary.app'],
  ['notarizeAndStapleDmg', notarizeAndStapleDmg, 'emdash-arm64.dmg'],
] as const)('%s', (_name, notarizeAndStaple, file) => {
  it('validates the ticket after notarization finishes', async () => {
    const calls: string[] = [];
    const notarize = vi.fn(async () => {
      await Promise.resolve();
      calls.push('notarized');
    });
    const path = join(root, file);

    await notarizeAndStaple(path, CREDENTIALS, {
      notarize,
      exec: (command) => {
        calls.push(command);
        return '';
      },
    });

    expect(notarize).toHaveBeenCalledExactlyOnceWith({
      tool: 'notarytool',
      appPath: path,
      ...CREDENTIALS,
    });
    expect(calls).toEqual(['notarized', `xcrun stapler validate "${path}"`]);
  });

  it('rejects when notarization fails, without validating', async () => {
    const exec = vi.fn(() => '');
    const notarize = async () => {
      throw new Error('Invalid');
    };
    await expect(
      notarizeAndStaple(join(root, file), CREDENTIALS, { notarize, exec })
    ).rejects.toThrow('Invalid');
    expect(exec).not.toHaveBeenCalled();
  });

  it('rejects when no valid ticket is stapled', async () => {
    const exec = () => {
      throw new Error('does not have a ticket stapled to it');
    };
    await expect(
      notarizeAndStaple(join(root, file), CREDENTIALS, { notarize: async () => {}, exec })
    ).rejects.toThrow('does not have a ticket stapled to it');
  });
});

describe('verifyMacReleaseArtifacts', () => {
  interface Artifact {
    app?: string;
    stapled?: boolean;
    trusted?: boolean;
  }

  const good: Artifact = { app: 'Emdash.app', stapled: true, trusted: true };

  /** Simulates the macOS tools: attach and ditto expose an app, detach hides it again. */
  function fakeMac(artifacts: Record<string, Artifact>, { busyDetaches = 0 } = {}) {
    const commands: string[] = [];
    for (const name of Object.keys(artifacts)) writeFileSync(join(releaseDir, name), '');

    const expose = (artifactPath: string, dir: string) => {
      const artifact = artifacts[artifactPath.slice(releaseDir.length + 1)];
      if (!artifact.app) return;
      const contents = join(dir, artifact.app, 'Contents');
      mkdirSync(contents, { recursive: true });
      if (artifact.stapled) writeFileSync(join(contents, 'CodeResources'), 'ticket');
      if (artifact.trusted) writeFileSync(join(contents, 'trusted'), '');
    };

    const exec = (command: string): string => {
      const [first, second = ''] = [...command.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      const tool = command.slice(0, command.indexOf(' "'));
      commands.push(tool);
      switch (tool) {
        case 'hdiutil attach':
        case 'ditto -x -k':
          expose(first, second);
          return '';
        case 'hdiutil detach':
          if (busyDetaches-- > 0) throw new Error('Resource busy');
          for (const entry of readdirSync(first)) rmSync(join(first, entry), { recursive: true });
          return '';
        case 'xcrun stapler validate':
          if (!existsSync(join(first, 'Contents/CodeResources'))) throw new Error('not stapled');
          return '';
        case 'spctl -a -vv --type execute':
          if (!existsSync(join(first, 'Contents/trusted'))) throw new Error('rejected');
          return '';
        default:
          throw new Error(`Unexpected command: ${command}`);
      }
    };
    return { commands, exec };
  }

  it('checks stapling and Gatekeeper for the app in every DMG and ZIP', () => {
    const { commands, exec } = fakeMac({
      'emdash-arm64.dmg': good,
      'emdash-x64.dmg': good,
      'emdash-arm64.zip': good,
      'emdash-x64.zip': good,
      'emdash-arm64.zip.blockmap': {},
      'latest-mac.yml': {},
    });
    verifyMacReleaseArtifacts(releaseDir, 'Emdash.app', { exec });

    const checks = ['xcrun stapler validate', 'spctl -a -vv --type execute'];
    const dmg = ['hdiutil attach', ...checks, 'hdiutil detach'];
    const zip = ['ditto -x -k', ...checks];
    expect(commands).toEqual([...dmg, ...dmg, ...zip, ...zip]);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('supports an app name with a space', () => {
    const canary = { ...good, app: 'Emdash Canary.app' };
    const { exec } = fakeMac({ 'a.dmg': canary, 'a.zip': canary });
    expect(() =>
      verifyMacReleaseArtifacts(releaseDir, 'Emdash Canary.app', { exec })
    ).not.toThrow();
  });

  it.each([
    ['no DMG', { 'a.zip': good }, 'No .dmg files found'],
    ['no ZIP', { 'a.dmg': good }, 'No .zip files found'],
  ])('fails when there is %s', (_name, artifacts, message) => {
    const { commands, exec } = fakeMac(artifacts as Record<string, Artifact>);
    expect(() => verifyMacReleaseArtifacts(releaseDir, 'Emdash.app', { exec })).toThrow(message);
    expect(commands).toEqual([]);
  });

  const defects: [string, Artifact, string][] = [
    ['a missing app', {}, 'No Emdash.app found inside'],
    ['an unstapled app', { ...good, stapled: false }, 'not stapled'],
    ['an app rejected by Gatekeeper', { ...good, trusted: false }, 'rejected'],
  ];
  it.each(
    ['dmg', 'zip'].flatMap((format) =>
      defects.map(([name, artifact, message]) => ({ format, name, artifact, message }))
    )
  )('fails on $name in the $format and cleans up', ({ format, artifact, message }) => {
    const { commands, exec } = fakeMac({
      'a.dmg': good,
      'a.zip': good,
      [`a.${format}`]: artifact,
    });
    expect(() => verifyMacReleaseArtifacts(releaseDir, 'Emdash.app', { exec })).toThrow(message);
    expect(commands.filter((command) => command === 'hdiutil detach')).toHaveLength(1);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('checks every ZIP, not only the first', () => {
    const { exec } = fakeMac({
      'a.dmg': good,
      'emdash-arm64.zip': good,
      'emdash-x64.zip': { ...good, stapled: false },
    });
    expect(() => verifyMacReleaseArtifacts(releaseDir, 'Emdash.app', { exec })).toThrow(
      'not stapled'
    );
  });

  it('retries a busy detach', () => {
    const { commands, exec } = fakeMac({ 'a.dmg': good, 'a.zip': good }, { busyDetaches: 1 });
    verifyMacReleaseArtifacts(releaseDir, 'Emdash.app', { exec });
    expect(commands.filter((command) => command === 'hdiutil detach')).toHaveLength(2);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('leaves the contents of a volume that cannot be detached', () => {
    const { exec } = fakeMac({ 'a.dmg': good, 'a.zip': good }, { busyDetaches: 2 });
    verifyMacReleaseArtifacts(releaseDir, 'Emdash.app', { exec });
    const [mountpoint] = readdirSync(temp);
    expect(existsSync(join(temp, mountpoint, 'Emdash.app'))).toBe(true);
  });
});
