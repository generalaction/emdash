import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renameReplacing } from './src/runtimes/host-settings/node/atomic-file';
import { HostSettingsRuntime } from './src/runtimes/host-settings/node/runtime';

// Windows checks for #3604: run with `node win-scenarios.mjs`.
const log = (label: string, value: unknown) => console.log(`${label}: ${JSON.stringify(value)}`);

/** Opens `file` from another process (PowerShell) without delete sharing, for `ms`. */
async function holdOpen(file: string, ms: number): Promise<Promise<void>> {
  const ps = spawn('powershell', [
    '-NoProfile',
    '-Command',
    `$f=[IO.File]::Open('${file}','Open','Read','ReadWrite'); 'open'; Start-Sleep -Milliseconds ${ms}; $f.Close(); 'closed'`,
  ]);
  await new Promise<void>((resolve) => ps.stdout.once('data', () => resolve()));
  return new Promise((resolve) => ps.once('exit', () => resolve()));
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-win-'));
const settingsPath = path.join(root, 'host-settings.json');
const runtime = new HostSettingsRuntime({ settingsPath });
const read = () => fs.readFile(settingsPath, 'utf8');

// 1. Normal save, then a second save (replacing an existing file).
log('1 save new', await runtime.update({ tmux: true }));
log('1 save existing', await runtime.update({ shellSetup: 'nvm use' }));
log('1 file', JSON.parse(await read()));
log('1 stat', await fs.stat(settingsPath).then((s) => ({ mode: s.mode.toString(8), uid: s.uid, gid: s.gid })));

// 2a. Plain rename while another process holds the file (what the PR did without retry).
await fs.writeFile(path.join(root, 'other.tmp'), 'x');
let held = await holdOpen(settingsPath, 1500);
log('2a plain rename while held', await fs.rename(path.join(root, 'other.tmp'), settingsPath).then(() => 'ok', (e) => e.code));
log('2a in-place writeFile while held (main)', await fs.writeFile(settingsPath, (await read())).then(() => 'ok', (e) => e.code));
await held;

// 2b. Save while held briefly (200 ms): the retry succeeds.
held = await holdOpen(settingsPath, 200);
const t0 = Date.now();
log('2b save while held 200ms', await runtime.update({ worktreeRoot: 'C:\\wt' }));
log('2b took ms', Date.now() - t0);
await held;

// 2c. Save while held for 3 s: clear error, old file intact, no temporary files left.
const before = await read();
held = await holdOpen(settingsPath, 3000);
const t1 = Date.now();
log('2c save while held 3s', await runtime.update({ tmux: false }));
log('2c took ms', Date.now() - t1);
await held;
log('2c old file intact', (await read()) === before);
log('2c dir', await fs.readdir(root));

// 3. Read-only file (attrib +r).
await fs.chmod(settingsPath, 0o444);
log('3 save read-only', await runtime.update({ tmux: false }));
log('3 in-place writeFile on read-only (main)', await fs.writeFile(settingsPath, before).then(() => 'ok', (e) => e.code));
log('3 file unchanged', (await read()) === before);
await fs.chmod(settingsPath, 0o666);

// 4. Unparsable file: kept aside, warning stays.
await fs.writeFile(settingsPath, '{"shellSetup": "nvm use", "tmux": true,}');
log('4 save unparsable', await runtime.update({ tmux: false }));
log('4 dir', await fs.readdir(root));
log('4 file', JSON.parse(await read()));
log('4 get', await runtime.get());

// 5. The retry helper directly (real rename, file held 150 ms).
await fs.writeFile(path.join(root, 'r.tmp'), 'y');
held = await holdOpen(settingsPath, 150);
log('5 renameReplacing while held 150ms', await renameReplacing(path.join(root, 'r.tmp'), settingsPath).then(() => 'ok', (e) => e.code));
await held;

runtime.dispose();
await fs.rm(root, { recursive: true, force: true });
