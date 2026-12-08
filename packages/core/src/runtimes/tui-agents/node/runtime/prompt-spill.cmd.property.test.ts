import { readFile } from 'node:fs/promises';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveLocalPtySpawn } from '#services/pty/api';
import { deliversExactly, simulateCmdLaunch } from '../testing/cmd-line';
import { spillPromptForCmd, type PromptSpillResult } from './prompt-spill';

// Law: for every prompt, what spillPromptForCmd leaves for a command line cmd.exe reads reaches the
// agent exactly, judged by a model of cmd.exe and the usual Windows argument parsers
// (`testing/cmd-line.ts`), on both routes through cmd.exe: a cmd shell setup before an `.exe`, and
// an agent installed as a `.cmd` wrapper. A prompt left on the line arrives as written; otherwise
// the line carries a pointer that arrives as written and names a file holding the prompt exactly.

const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const ENV = { PATH: 'C:\\Windows\\System32', a: 'x y', ComSpec: 'C:\\cmd.exe' };
const CMD_PROFILE = {
  id: 'cmd',
  resolvedShellId: 'cmd',
  resolvedFromSystem: true,
  executable: 'C:\\Windows\\System32\\cmd.exe',
  family: 'windows-cmd' as const,
  interactiveArgs: [],
  commandArgs: ['/d', '/s', '/c'],
};

const spills: PromptSpillResult[] = [];
afterEach(async () => {
  await Promise.all(spills.splice(0).map((spill) => spill.cleanup()));
});

const ROUTES = [
  { name: 'cmd shell setup', command: 'C:\\Tools\\agent.exe', shellSetup: 'set READY=1' },
  { name: '.cmd wrapper', command: 'C:\\npm\\agent.cmd', shellSetup: undefined },
] as const;

function line(route: (typeof ROUTES)[number], prompt: string): string {
  const { invocation } = resolveLocalPtySpawn({
    intent: {
      kind: 'run-command',
      cwd: 'C:\\work',
      command: { kind: 'argv', command: route.command, args: ['--session', 'abc', prompt] },
      ...(route.shellSetup ? { shellSetup: route.shellSetup } : {}),
      shellProfile: CMD_PROFILE,
    },
    platform: 'win32',
    env: ENV,
  });
  if (invocation.kind !== 'windows-command-line') throw new Error('expected a cmd.exe line');
  return invocation.rawArguments;
}

const pieces = fc.constantFrom(
  ...['a', 'Z', '7', ' ', '.', ':', '_', '/', '#', '$', '+', '-'],
  ...['%', '%%', '"', '^', '&', '|', '<', '>', '(', ')', '!', '!x!', '\\', ','],
  ...[';', '=', '*', '?', '[', ']', '{', '}', "'", '`', '@', '~', '\t', '\n', '\r'],
  ...['é', '日', '🎉']
);
const promptArb = fc.oneof(
  fc.array(pieces, { minLength: 1, maxLength: 12 }).map((parts) => parts.join('')),
  fc.stringMatching(/^[a-z]{1,8}( [a-z]{1,8}){0,4}$/)
);

describe('spillPromptForCmd (property)', () => {
  it(
    'leaves only what reaches the agent exactly on a line cmd.exe reads',
    async () => {
      await fc.assert(
        fc.asyncProperty(promptArb, async (prompt) => {
          const result = await spillPromptForCmd(prompt);
          spills.push(result);
          for (const route of ROUTES) {
            const launch = simulateCmdLaunch(line(route, result.prompt), ENV, {
              wrapper: route.command.endsWith('.cmd'),
            });
            const commands = route.shellSetup ? 2 : 1;
            expect({
              route: route.name,
              exact: deliversExactly(launch, result.prompt, commands),
            }).toEqual({ route: route.name, exact: true });
          }
          if (result.prompt !== prompt) {
            const file = /Read the file at (.+) and complete the task/.exec(result.prompt)?.[1];
            expect(await readFile(file!, 'utf8')).toBe(prompt);
          }
        }),
        { interruptAfterTimeLimit: TIMEOUT * 0.8, markInterruptAsFailure: true }
      );
    },
    TIMEOUT
  );
});
