import { readFile } from 'node:fs/promises';
import { ok } from '@emdash/shared';
import { noopLogger } from '@emdash/shared/logger';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import { resolveLocalPtySpawn } from '#services/pty/api';
import { FakePtySpawner } from '#services/pty/testing';
import { createMemorySessionIntentStore } from '#services/session-intents/node';
import type { TuiAgentStartInput } from '../../api';
import { deliversExactly, simulateCmdLaunch } from '../testing/cmd-line';
import { TuiAgentsRuntime } from './runtime';

// Law: for every Windows launch plan and first prompt, the prompt reaches the agent exactly. The
// expectation comes from the plan alone: the line goes through cmd.exe when the agent resolves
// to a `.cmd` or `.bat` file, or when a shell setup runs and cmd.exe is the system shell. Then a
// model of cmd.exe and the usual Windows argument parsers (`testing/cmd-line.ts`) must find the
// prompt, or a pointer to a file holding it exactly, as the agent's last argument; otherwise the
// agent's command is built with the prompt as written.

const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

const planArb = fc.record({
  shellSetup: fc.constantFrom(undefined, 'set READY=1'),
  comSpec: fc.constantFrom(
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
  ),
  // The agent, by full path or by a name found only on the provider's PATH.
  agent: fc.constantFrom(
    { command: 'C:\\Tools\\agent.exe', file: 'C:\\Tools\\agent.exe' },
    { command: 'C:\\npm\\agent.cmd', file: 'C:\\npm\\agent.cmd' },
    { command: 'C:\\npm\\agent.BAT', file: 'C:\\npm\\agent.BAT' },
    { command: 'myagent', file: 'C:\\providers\\myagent.CMD' }
  ),
  providerPathKey: fc.constantFrom('PATH', 'Path'),
});
const pieces = fc.constantFrom(
  ...['a', 'Z', '7', ' ', '.', ':', '/', '-', '%', '%%', '"', '^', '&', '|', '!', '\\'],
  ...[',', ';', '=', '*', '?', '[', "'", '@', '\n', '\r', 'é', '🎉']
);
const promptArb = fc.array(pieces, { minLength: 1, maxLength: 12 }).map((parts) => parts.join(''));

function batchLine(file: string, prompt: string, env: Record<string, string>): string {
  const { invocation } = resolveLocalPtySpawn({
    intent: {
      kind: 'run-command',
      cwd: 'C:\\work',
      command: { kind: 'argv', command: file, args: ['--session', 'abc', prompt] },
    },
    platform: 'win32',
    env,
  });
  return invocation.kind === 'windows-command-line' ? invocation.rawArguments : '';
}

describe('TuiAgentsRuntime on Windows (property)', () => {
  it(
    'delivers the first prompt exactly, whatever the launch plan',
    async () => {
      await fc.assert(
        fc.asyncProperty(planArb, promptArb, async (plan, prompt) => {
          const env = { Path: 'C:\\Windows\\System32', a: 'x y', ComSpec: plan.comSpec };
          const spawner = new FakePtySpawner();
          const buildPromptCommand = vi.fn((_id: string, context: { initialPrompt?: string }) =>
            Promise.resolve(
              ok({
                command: plan.agent.command,
                args: [
                  '--session',
                  'abc',
                  ...(context.initialPrompt ? [context.initialPrompt] : []),
                ],
                env: {},
              })
            )
          );
          const runtime = new TuiAgentsRuntime({
            agentHost: {
              homeDir: 'C:\\Users\\test',
              resolveTuiProvider: vi.fn(() => ({
                name: 'Test Agent',
                prompt: { kind: 'argv' },
                hooks: { kind: 'none' },
                buildCommand: () => ({ command: 'agent', args: [], env: {} }),
              })),
              get: vi.fn(() => ({ capabilities: { hooks: { kind: 'none' } }, behavior: {} })),
              buildPromptCommand,
            } as unknown as AgentPluginHost,
            env: async () => env,
            exec: {
              root: '',
              supportsLocalSpawn: true,
              exec: vi.fn(() => Promise.resolve({ stdout: '', stderr: '' })),
              execStreaming: vi.fn(() => Promise.resolve({ exitCode: 0 })),
              dispose: vi.fn(),
            },
            intents: createMemorySessionIntentStore(),
            spawner,
            platform: 'win32',
            fileExists: (path) => path.toLowerCase() === plan.agent.file.toLowerCase(),
            logger: noopLogger,
          });
          try {
            const input: TuiAgentStartInput = {
              conversationId: 'conversation-1',
              providerId: 'test',
              cwd: 'C:\\work',
              sessionId: null,
              model: null,
              initialPrompt: prompt,
              cols: 120,
              rows: 30,
              providerVars: { [plan.providerPathKey]: 'C:\\providers' },
              ...(plan.shellSetup ? { shellSetup: plan.shellSetup } : {}),
            };
            expect((await runtime.startSession(input)).success).toBe(true);
            const { invocation } = spawner.specs.at(-1)!;
            const wrapper = /\.(cmd|bat)$/i.test(plan.agent.file);
            const throughCmd =
              wrapper || (plan.shellSetup !== undefined && plan.comSpec.endsWith('cmd.exe'));
            if (!throughCmd) {
              expect(buildPromptCommand.mock.calls.at(-1)![1].initialPrompt).toBe(prompt);
              return;
            }
            // What the agent's command was built with: the prompt, or a pointer to its file.
            const delivered = buildPromptCommand.mock.calls.at(-1)![1].initialPrompt ?? '';
            // The line cmd.exe reads: the launch's own, or the one a shell other than cmd.exe
            // hands cmd.exe to start the batch file.
            const raw =
              invocation.kind === 'windows-command-line'
                ? invocation.rawArguments
                : batchLine(plan.agent.file, delivered, env);
            const commands = invocation.kind === 'windows-command-line' && plan.shellSetup ? 2 : 1;
            const launch = simulateCmdLaunch(raw, { ...env, PATH: env.Path }, { wrapper });
            expect(deliversExactly(launch, delivered, commands)).toBe(true);
            if (delivered === prompt) return;
            const file = /Read the file at (.+) and complete the task/.exec(delivered)?.[1];
            expect(file).toBeDefined();
            expect(await readFile(file!, 'utf8')).toBe(prompt);
          } finally {
            await runtime.dispose();
          }
        }),
        { interruptAfterTimeLimit: TIMEOUT * 0.8, markInterruptAsFailure: true }
      );
    },
    TIMEOUT
  );
});
