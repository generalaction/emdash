import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
// Run the oxlint bin script with the current Node binary. Spawning `pnpm` directly fails on
// Windows, where pnpm is a .cmd shim that spawn() cannot run without a shell.
const oxlintBin = path.join(
  path.dirname(createRequire(import.meta.url).resolve('oxlint/package.json')),
  'bin/oxlint',
);

/** Lints one file with the given config; resolves to the exit code and combined output. */
export function runOxlint(config, file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [oxlintBin, '--config', config, file], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}
