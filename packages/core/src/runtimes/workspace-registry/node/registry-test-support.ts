import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ContractClient } from '@emdash/wire/rpc';
import { snapshot, remote } from '@emdash/wire/state';
import { workspaceRegistryContract, type WorkspaceRecords } from '../api';

export const TEST_USER_ENV = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)
);

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim();
}

export async function makeRepo(root: string, name: string): Promise<string> {
  const repoPath = path.join(root, name);
  await fs.mkdir(repoPath, { recursive: true });
  git(repoPath, 'init', '--initial-branch=main');
  await fs.writeFile(path.join(repoPath, 'README.md'), `# ${name}\n`);
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-m', 'initial');
  return repoPath;
}

export async function exists(filePath: string): Promise<boolean> {
  return fs.lstat(filePath).then(
    () => true,
    () => false
  );
}

/** Script output, without the spaces and carriage return that `echo` leaves in `cmd`. */
export async function readScriptOutput(filePath: string): Promise<string> {
  return (await fs.readFile(filePath, 'utf8')).replace(/ *\r\n/g, '\n');
}

/**
 * A script command, valid in `sh` and `cmd`, that ends once `file` exists in its directory. It
 * fails after 30 seconds, so a failed test leaves no process behind.
 */
export function waitForFileCommand(file: string): string {
  return `node -e "setTimeout(process.exit, 30000, 1); setInterval(() => require('fs').existsSync('${file}') && process.exit(), 20)"`;
}

/** A shell setup, valid in the shell scripts run in, that sets one variable. */
export function exportCommand(name: string, value: string): string {
  return process.platform === 'win32' ? `set "${name}=${value}"` : `export ${name}=${value}`;
}

export async function eventually(
  assertion: () => void | Promise<void>,
  timeoutMs = 10_000
): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      await assertion();
      return;
    } catch (error) {
      if (Date.now() - started > timeoutMs) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

export async function readRecords(
  client: ContractClient<typeof workspaceRegistryContract>
): Promise<WorkspaceRecords> {
  const records = remote(workspaceRegistryContract.records, client.records);
  const model = records(undefined);
  try {
    await model.states.list.refresh();
    return snapshot(model.states.list).value ?? {};
  } finally {
    await records.dispose();
  }
}
