import { parseArgs } from 'node:util';
import { RELEASE_DIR } from './lib/config.ts';
import { fail, step } from './lib/log.ts';
import {
  findDmgs,
  notarizeAndStapleDmg,
  resolveAppleApiCredentials,
  verifyMacReleaseArtifacts,
} from './lib/mac-notarize.ts';

if (process.platform !== 'darwin') {
  console.log('Not macOS — skipping notarization.');
  process.exit(0);
}

const { values } = parseArgs({
  options: {
    'app-bundle': { type: 'string' },
  },
  strict: true,
});

if (!values['app-bundle']) {
  fail('--app-bundle is required (e.g. --app-bundle "Emdash.app")');
}

const appBundle = values['app-bundle'];

const { credentials, cleanup } = resolveAppleApiCredentials();
try {
  // One at a time, so a rejected DMG stops the release before the next upload to Apple.
  for (const dmg of findDmgs(RELEASE_DIR)) {
    await notarizeAndStapleDmg(dmg, credentials);
  }
} finally {
  cleanup();
}

// build.ts --notarize-app staples the app before packaging; confirm that the ticket shipped.
step('Verifying the app inside each DMG and ZIP');
verifyMacReleaseArtifacts(RELEASE_DIR, appBundle);
