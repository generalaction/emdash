/**
 * Properties of every provider's TUI launch command, for every prompt text and launch context:
 * - delivering a prompt adds exactly the flag its prompt capability declares and the prompt, as one
 *   argument, and changes nothing else; a stdin-pipe prompt reaches the agent byte for byte through
 *   a real shell; a PTY-only provider's command never carries it;
 * - resuming never carries the prompt;
 * - no launch is in one-shot print mode (`-p`, `--print`) unless `-p` is the declared prompt flag;
 * - a stored model id the provider offered before launches as one it offers now;
 * - a provider that resumes by id resumes the captured provider session, never the conversation id.
 *
 * Guards (each fails with the defect put back):
 * - 52befe115d, d5df8f4a7a (#565, #1948) OpenCode prompt passed with `-p` instead of `--prompt`
 * - d77b77b431 (#2413) Continue launched in headless `-p` mode instead of a positional prompt
 * - 8d7155487a (#960) Cursor's auto-approve flag was `-p` (print mode), so the TUI exited
 * - aa4e6aa2df (#2848) Amp launched a stored legacy mode (`-m deep`) the CLI no longer accepts
 * - ee580f676f (#2594) Jules and Freebuff given the prompt as an argv positional they reject
 * - 0231e28220 (#3152) Claude resumed the conversation id after an in-session `/resume` switch
 * - da9d5ff2eb (#3234) Antigravity resumed `--conversation=<conversation id>`, unknown to agy
 * - 29fd4dad41 (#2627) Amp restarted a fresh thread instead of resuming the captured one
 * - d4a8fccb3a (#2751) Pi resumed with `-c` (latest session) instead of the stored session
 * - 55f37d97f6 (#2367) OpenCode resumed `--continue` instead of the exact captured session
 */
import { spawnSync } from 'node:child_process';
import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pluginRegistry } from '../registry';

/** Prompt text as a user can type it: any length, quotes, newlines, dashes, unicode, `$()`. */
/** In every generated prompt, so "is the prompt anywhere in argv" has no false positives. */
const MARK = '\u24c5\u24c5';

const promptPart = fc
  .array(
    fc.oneof(
      fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 }),
      fc.constantFrom(
        '-',
        '--',
        '- ',
        '-p',
        '--yolo',
        '"',
        "'",
        '\\',
        '\n',
        '\r\n',
        '\t',
        ' ',
        '$(id)',
        '`id`',
        '$HOME',
        ';',
        '|',
        '&&',
        '%s',
        '*',
        '!',
        '#',
        '日本語',
        '🙂'
      )
    ),
    { maxLength: 6 }
  )
  .map((parts) => parts.join('').replace(/\0/g, ''));

// The app trims the prompt before it stores it (createTask), so that is what reaches a plugin.
const promptText = fc
  .tuple(promptPart, promptPart)
  .map(([left, right]) => `${left}${MARK}${right}`.trim());

const contextFields = fc.record({
  autoApprove: fc.boolean(),
  model: fc.constantFrom('', 'some-model'),
  extraArgs: fc.constantFrom<string[] | undefined>(undefined, [], ['--verbose']),
  // Every conversation has an id (createConversation), so the builders always receive one.
  sessionId: fc.constant('0b5c8a3e-1d2f-4a6b-9c7d-8e9f0a1b2c3d'),
});

/** Left out: Rovo's command does not carry an initial prompt. */
const KNOWN_LIVE = new Set(['rovo']);

/** Providers that start a different subcommand when there is a prompt (`crush run`, `goose run`). */
const PROMPT_MODE_SUBCOMMAND = new Set(['charm', 'goose']);

const providers = pluginRegistry
  .getAll()
  .filter((plugin) => plugin.capabilities.prompt && plugin.behavior.prompt)
  .map((plugin) => plugin.metadata.id)
  .filter((id) => !KNOWN_LIVE.has(id));

/** Provider session ids in the shapes providers report (`ses_…`, `T-<uuid>`, a UUID, a slug). */
const providerSessionId = fc.oneof(
  fc.stringMatching(/^ses_[A-Za-z0-9]{8,26}$/),
  fc.uuid().map((uuid) => `T-${uuid}`),
  fc.uuid(),
  fc.stringMatching(/^[a-z0-9][a-z0-9-]{5,30}$/)
);

/**
 * Resumable providers that resume a named session: their resume command must carry a captured
 * provider session id. The rest resume the latest session (`--continue`, `--resume` with no id).
 * Every resumable provider is in exactly one list (checked below), so a new one is classified.
 */
const RESUMES_BY_ID = [
  'amp',
  'antigravity',
  'auggie',
  'claude',
  'codebuddy',
  'codex',
  'commandcode',
  'copilot',
  'droid',
  'goose',
  'grok',
  'kimi',
  'kiro',
  'mimocode',
  'oh-my-pi',
  'opencode',
  'pi',
  'prime-agent',
  'qoder',
  'qwen',
];
const RESUMES_LATEST = [
  'bob',
  'continue',
  'cursor',
  'devin',
  'hermes',
  'junie',
  'kilocode',
  'letta',
];

const stdinProviders = providers.filter(
  (id) => pluginRegistry.get(id)!.capabilities.prompt.kind === 'stdin-pipe'
);

function splitFlag(flag: string): string[] {
  return flag.split(/\s+/).filter(Boolean);
}

/** Whether `run` occurs in `args` as consecutive elements. */
function containsRun(args: string[], run: string[]): boolean {
  for (let i = 0; i + run.length <= args.length; i++) {
    if (run.every((arg, k) => args[i + k] === arg)) return true;
  }
  return false;
}

/** How many ways `withRun` is `base` with `run` inserted at one position. */
function insertionsOf(base: string[], withRun: string[], run: string[]): number {
  if (withRun.length !== base.length + run.length) return 0;
  let count = 0;
  for (let i = 0; i <= base.length; i++) {
    const candidate = [...base.slice(0, i), ...run, ...base.slice(i)];
    if (candidate.every((arg, k) => arg === withRun[k])) count++;
  }
  return count;
}

/** The slow-property timeout from the testing workflow: it scales with the run count. */
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe('initial prompt delivery', () => {
  // In the shell test, `agent` is a shell function that ignores its arguments and echoes stdin.
  const cli = 'agent';

  it.each(providers)('%s reproduces the prompt exactly, once, where its capability says', (id) => {
    fc.assert(
      fc.property(promptText, contextFields, (prompt, fields) => {
        const plugin = pluginRegistry.get(id)!;
        const capability = plugin.capabilities.prompt;
        const ctx: CommandContext = { cli, isResuming: false, initialPrompt: prompt, ...fields };
        const command = plugin.behavior.prompt!.buildCommand(ctx);

        const withoutPrompt = plugin.behavior.prompt!.buildCommand({
          ...ctx,
          initialPrompt: undefined,
        });

        switch (capability.kind) {
          case 'argv': {
            expect(command.command).toBe(cli);
            // Delivering the prompt adds exactly the declared flag and the prompt, as one
            // argument, and changes nothing else. A prompt that starts with `-` may instead take
            // the dash-safe form: after `--`, joined to its flag or to a long prompt flag, or after
            // one space.
            const flag = splitFlag(capability.flag ?? '');
            const forms = [[...flag, prompt]];
            if (prompt.startsWith('-')) {
              const last = flag[flag.length - 1];
              forms.push([...flag, ` ${prompt}`]);
              if (last === undefined || last === '--')
                forms.push([...flag.slice(0, -1), '--', prompt]);
              else forms.push([...flag.slice(0, -1), `${last}=${prompt}`]);
              const joined = command.args.find((arg) => /^--[a-z-]+=/.test(arg));
              if (joined !== undefined && joined.slice(joined.indexOf('=') + 1) === prompt) {
                forms.push([joined]);
              }
            }
            const delivered = forms.some((added) =>
              PROMPT_MODE_SUBCOMMAND.has(id)
                ? containsRun(command.args, added)
                : insertionsOf(withoutPrompt.args, command.args, added) >= 1
            );
            expect(delivered).toBe(true);
            break;
          }
          case 'stdin-pipe': {
            // Checked through a real shell in its own property below.
            expect(command.command).toBe('bash');
            break;
          }
          default: {
            expect(command).toEqual(withoutPrompt);
          }
        }
        if (capability.kind !== 'stdin-pipe') {
          expect(command.args.filter((arg) => arg.includes(MARK))).toHaveLength(
            capability.kind === 'argv' ? 1 : 0
          );
        }
        expect(Object.values(command.env).some((value) => value.includes(MARK))).toBe(false);
      })
    );
  });

  it.each(stdinProviders)(
    '%s pipes the exact prompt to the agent through the shell',
    { timeout: TIMEOUT },
    (id) => {
      if (process.platform === 'win32') return;
      const plugin = pluginRegistry.get(id)!;
      // One shell per batch of prompts keeps a run fast; a failure shrinks to one prompt.
      fc.assert(
        fc.property(
          fc.array(fc.tuple(promptText, contextFields), { minLength: 1, maxLength: 4 }),
          (cases) => {
            const lines = cases.map(([prompt, fields]) => {
              const command = plugin.behavior.prompt!.buildCommand({
                cli,
                isResuming: false,
                initialPrompt: prompt,
                ...fields,
              });
              expect(command.command).toBe('bash');
              expect(command.args[0]).toBe('-c');
              return command.args[1];
            });
            const script = [
              `agent() { local text; IFS= read -r -d '' text; printf '%s' "$text"; }`,
              ...lines.map((line) => `{ ${line}\n}; printf '\\0'`),
            ].join('\n');
            const run = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
            expect(run.stdout.split('\0').slice(0, -1)).toEqual(
              cases.map(([prompt]) => `${prompt}\n`)
            );
          }
        ),
        {
          interruptAfterTimeLimit: 0.8 * TIMEOUT,
          markInterruptAsFailure: true,
        }
      );
    }
  );

  it.each(providers)('%s never delivers the prompt when resuming', (id) => {
    fc.assert(
      fc.property(
        promptText,
        contextFields,
        fc.constantFrom<string | undefined>(undefined, 'ses_native123'),
        (prompt, fields, providerSessionId) => {
          const plugin = pluginRegistry.get(id)!;
          const ctx: CommandContext = {
            cli,
            isResuming: true,
            initialPrompt: prompt,
            providerSessionId,
            ...fields,
          };
          const command = plugin.behavior.prompt!.buildCommand(ctx);
          expect([command.command, ...command.args].some((arg) => arg.includes(MARK))).toBe(false);
        }
      )
    );
  });

  it('classifies every resumable provider as resuming by id or the latest session', () => {
    const resumable = pluginRegistry
      .getAll()
      .filter((plugin) => plugin.capabilities.sessions?.kind === 'resumable')
      .map((plugin) => plugin.metadata.id)
      .sort();
    expect([...RESUMES_BY_ID, ...RESUMES_LATEST].sort()).toEqual(resumable);
  });

  it.each(RESUMES_BY_ID)(
    '%s resumes the captured provider session, never the conversation id',
    (id) => {
      const plugin = pluginRegistry.get(id)!;
      const validate = plugin.behavior.sessions?.validateSessionId;
      fc.assert(
        fc.property(providerSessionId, contextFields, (captured, fields) => {
          fc.pre(captured !== fields.sessionId && (!validate || validate(captured)));
          const command = plugin.behavior.prompt!.buildCommand({
            cli,
            isResuming: true,
            providerSessionId: captured,
            ...fields,
          });
          const carriers = command.args.filter((arg) => arg.includes(captured));
          expect(carriers).toHaveLength(1);
          expect(carriers[0] === captured || carriers[0].endsWith(`=${captured}`)).toBe(true);
          expect(command.args.some((arg) => arg.includes(fields.sessionId))).toBe(false);
        })
      );
    }
  );

  /** Flags that switch an agent CLI to one-shot print/headless mode, which exits after a reply. */
  const PRINT_MODE_FLAGS = ['-p', '--print', '--headless', '--non-interactive'];

  it.each(providers)('%s never launches the TUI in print mode', (id) => {
    const plugin = pluginRegistry.get(id)!;
    const capability = plugin.capabilities.prompt;
    const promptFlag = capability.kind === 'argv' ? splitFlag(capability.flag ?? '') : [];
    fc.assert(
      fc.property(
        fc.option(promptText, { nil: undefined }),
        contextFields,
        fc.boolean(),
        (prompt, fields, isResuming) => {
          const command = plugin.behavior.prompt!.buildCommand({
            cli,
            isResuming,
            initialPrompt: prompt,
            ...fields,
          });
          command.args.forEach((arg, i) => {
            if (!PRINT_MODE_FLAGS.includes(arg)) return;
            // Only as the declared prompt flag, right before the prompt.
            expect(promptFlag).toEqual([arg]);
            expect(command.args[i + 1]).toBe(prompt);
          });
        }
      )
    );
  });

  /** Model ids a provider offered before and users may still have stored. */
  const RETIRED_MODELS: Record<string, string[]> = { amp: ['deep', 'rush', 'smart'] };

  it.each(Object.keys(RETIRED_MODELS))(
    '%s launches every model it offers or offered as a model it offers now',
    (id) => {
      const plugin = pluginRegistry.get(id)!;
      const models = plugin.capabilities.models;
      const offered = models.kind === 'selectable' ? Object.keys(models.modelOptions ?? {}) : [];
      expect(offered.length).toBeGreaterThan(0);
      fc.assert(
        fc.property(
          fc.constantFrom(...offered, ...RETIRED_MODELS[id]),
          contextFields,
          (model, fields) => {
            const { args } = plugin.behavior.prompt!.buildCommand({
              cli,
              isResuming: false,
              ...fields,
              model,
            });
            const at = args.indexOf('-m');
            expect(at).toBeGreaterThanOrEqual(0);
            expect(offered).toContain(args[at + 1]);
          }
        )
      );
    }
  );
});
