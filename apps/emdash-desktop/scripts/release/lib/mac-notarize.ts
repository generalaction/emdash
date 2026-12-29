import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { notarize } from '@electron/notarize';
import type { AfterPackContext } from 'electron-builder';
import { exec } from './exec.ts';
import { info, step, warn } from './log.ts';

export interface AppleApiCredentials {
  /** Path to the App Store Connect API key (.p8). */
  appleApiKey: string;
  appleApiKeyId: string;
  appleApiIssuer: string;
}

export interface ResolvedAppleApiCredentials {
  credentials: AppleApiCredentials;
  /** Removes the temporary key file, if one was written. Safe to call more than once. */
  cleanup: () => void;
}

export interface MacNotarizeDeps {
  notarize: (
    options: AppleApiCredentials & { tool: 'notarytool'; appPath: string }
  ) => Promise<void>;
  exec: typeof exec;
}

const defaultDeps: MacNotarizeDeps = { notarize, exec };

/**
 * Reads the Apple Notary API key from the environment. Inline key content is written to a private
 * temporary file, because notarytool only accepts a path. The file is removed by `cleanup()`, or
 * when the process exits, which covers `fail()` and uncaught errors.
 */
export function resolveAppleApiCredentials(
  env: NodeJS.ProcessEnv = process.env
): ResolvedAppleApiCredentials {
  const key = env.APPLE_API_KEY || env.APPLE_API_KEY_CONTENT;
  const appleApiKeyId = env.APPLE_API_KEY_ID;
  const appleApiIssuer = env.APPLE_API_ISSUER;

  const missing = [
    !key && 'APPLE_API_KEY or APPLE_API_KEY_CONTENT',
    !appleApiKeyId && 'APPLE_API_KEY_ID',
    !appleApiIssuer && 'APPLE_API_ISSUER',
  ].filter(Boolean);
  if (!key || !appleApiKeyId || !appleApiIssuer) {
    throw new Error(`Apple API key is required for notarization; missing ${missing.join(', ')}`);
  }

  if (!key.includes('BEGIN PRIVATE KEY') && key.length <= 500) {
    // Never print the value: it may be malformed key content rather than a path.
    if (!existsSync(key))
      throw new Error('The Apple API key is neither a key nor an existing file');
    return { credentials: { appleApiKey: key, appleApiKeyId, appleApiIssuer }, cleanup: () => {} };
  }

  const dir = mkdtempSync(join(tmpdir(), 'apple-api-key-'));
  const cleanup = () => {
    process.off('exit', cleanup);
    rmSync(dir, { recursive: true, force: true });
  };
  process.once('exit', cleanup);
  try {
    const appleApiKey = join(dir, 'key.p8');
    writeFileSync(appleApiKey, key, { mode: 0o600 });
    return { credentials: { appleApiKey, appleApiKeyId, appleApiIssuer }, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** Path of the app that electron-builder has just signed, for use in its `afterSign` hook. */
export function signedAppPath(context: AfterPackContext): string {
  return join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
}

/**
 * Notarizes and staples a signed app bundle. Run this before the bundle is packaged: a ticket
 * stapled afterwards does not reach the DMG or ZIP that ships.
 */
export async function notarizeAndStapleApp(
  appPath: string,
  credentials: AppleApiCredentials,
  deps: Partial<MacNotarizeDeps> = {}
): Promise<void> {
  await notarizeAndStaple(appPath, credentials, { ...defaultDeps, ...deps });
}

/** Notarizes and staples a DMG container. */
export async function notarizeAndStapleDmg(
  dmgPath: string,
  credentials: AppleApiCredentials,
  deps: Partial<MacNotarizeDeps> = {}
): Promise<void> {
  await notarizeAndStaple(dmgPath, credentials, { ...defaultDeps, ...deps });
}

async function notarizeAndStaple(
  path: string,
  credentials: AppleApiCredentials,
  deps: MacNotarizeDeps
): Promise<void> {
  // @electron/notarize looks up a relative DMG path in its own temporary directory.
  const appPath = resolve(path);
  step(`Notarizing ${appPath}`);
  await deps.notarize({ tool: 'notarytool', appPath, ...credentials });
  deps.exec(`xcrun stapler validate "${appPath}"`, { echo: true });
  info(`Notarized and stapled: ${appPath}`);
}

/** Lists the DMGs in a release directory as absolute paths. */
export function findDmgs(releaseDir: string): string[] {
  return findArtifacts(releaseDir, '.dmg');
}

function findArtifacts(releaseDir: string, extension: '.dmg' | '.zip'): string[] {
  const artifacts = readdirSync(releaseDir)
    .filter((name) => name.endsWith(extension))
    .sort()
    .map((name) => resolve(releaseDir, name));
  if (artifacts.length === 0) throw new Error(`No ${extension} files found in ${releaseDir}`);
  return artifacts;
}

/**
 * Checks the app bundle inside every DMG and ZIP: it must carry a stapled ticket and pass
 * Gatekeeper. macOS auto-updates install from the ZIP, so both formats matter.
 */
export function verifyMacReleaseArtifacts(
  releaseDir: string,
  appBundle: string,
  deps: Partial<Pick<MacNotarizeDeps, 'exec'>> = {}
): void {
  const run = deps.exec ?? exec;
  const dmgs = findDmgs(releaseDir);
  const zips = findArtifacts(releaseDir, '.zip');

  for (const dmg of dmgs) {
    step(`Verifying ${appBundle} in ${dmg}`);
    const mountpoint = mkdtempSync(join(tmpdir(), 'dmg-'));
    let attached = false;
    try {
      run(`hdiutil attach "${dmg}" -mountpoint "${mountpoint}" -nobrowse -quiet`, { echo: true });
      attached = true;
      verifyApp(mountpoint, appBundle, dmg, run);
    } finally {
      if (attached) detach(mountpoint, run);
      removeMountpoint(mountpoint);
    }
  }

  for (const zip of zips) {
    step(`Verifying ${appBundle} in ${zip}`);
    const dir = mkdtempSync(join(tmpdir(), 'zip-'));
    try {
      run(`ditto -x -k "${zip}" "${dir}"`, { echo: true });
      verifyApp(dir, appBundle, zip, run);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function verifyApp(dir: string, appBundle: string, artifact: string, run: typeof exec): void {
  const appPath = join(dir, appBundle);
  if (!existsSync(appPath)) throw new Error(`No ${appBundle} found inside ${artifact}`);
  run(`xcrun stapler validate "${appPath}"`, { echo: true });
  run(`spctl -a -vv --type execute "${appPath}"`, { echo: true });
  info(`Stapled ticket and Gatekeeper check passed for ${artifact}`);
}

function detach(mountpoint: string, run: typeof exec): void {
  try {
    run(`hdiutil detach "${mountpoint}" -quiet`);
  } catch {
    // Spotlight or Gatekeeper can briefly hold the volume open.
    try {
      run(`hdiutil detach "${mountpoint}" -force -quiet`);
    } catch {
      warn(`Could not detach ${mountpoint}`);
    }
  }
}

function removeMountpoint(mountpoint: string): void {
  try {
    // Not recursive: if the volume is still mounted, leave its contents alone.
    rmdirSync(mountpoint);
  } catch {
    warn(`Could not remove ${mountpoint}`);
  }
}
