import { spawn, type StdioOptions } from 'node:child_process';

export async function runCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdio?: StdioOptions;
  } = {}
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio ?? 'inherit',
    });
    child.once('error', rejectPromise);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(
        new Error(
          `${command} exited ${signal === null ? `with code ${String(code)}` : `on signal ${signal}`}`
        )
      );
    });
  });
}

export async function runCommandOutput(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', rejectPromise);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise(stdout);
        return;
      }
      const output = stderr.trim();
      rejectPromise(
        new Error(
          `${command} exited ${signal === null ? `with code ${String(code)}` : `on signal ${signal}`}${
            output ? `: ${output}` : ''
          }`
        )
      );
    });
  });
}

export async function devBuildIdentifier(repositoryDirectory: string): Promise<string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  try {
    const sha = (
      await runCommandOutput('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: repositoryDirectory,
      })
    ).trim();
    if (/^[0-9A-Za-z]+$/.test(sha)) return `${sha}.${timestamp}`;
  } catch {
    // Fall back below when this source tree is not a git checkout.
  }
  return timestamp;
}
