/**
 * Properties, for every agent that takes its initial prompt on the command line:
 * - for every prompt text (leading dashes, only dashes, flag-shaped words, quotes, newlines,
 *   unicode), the prompt is delivered to the agent as the prompt;
 * - a prompt that does not start with `-` is passed in the agent's plain form (the table below):
 *   one argument after the agent's prompt flag, every other argument unchanged, in every context.
 *
 * For a prompt that starts with `-`, `buildStandardCommand` by default puts a positional prompt
 * after `--` and joins a flag's value to the flag (`--prompt=…`). Every argv agent is listed below
 * with the form it uses and the CLI version that form was checked against, so a new agent cannot
 * be added without a checked entry.
 */
import type { CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';
import { wrapWithStdinPipe } from '@emdash/core/services/agent-plugins/api/plugins/helpers';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pluginRegistry } from '../registry';

/**
 * The form of a prompt that starts with `-`. `separator`: `--`, then the prompt. `joined`:
 * `<flag>=<prompt>`, with the prompt flag or `joinedTo`. `leading-space`: the prompt after one
 * space. `as-is`: unchanged. `none`: the command carries no prompt.
 */
type Form = 'separator' | 'joined' | 'leading-space' | 'as-is' | 'none';

const FORMS: Record<string, { form: Form; checked: string; joinedTo?: string }> = {
  amp: { form: 'none', checked: 'stdin pipe, not argv' },
  antigravity: { form: 'leading-space', checked: 'agy 1.5.23' },
  auggie: { form: 'separator', checked: 'auggie 1.2.3' },
  autohand: { form: 'joined', checked: 'autohand-cli 0.9.13', joinedTo: '--prompt' },
  bob: { form: 'separator', checked: 'bob' },
  charm: { form: 'separator', checked: 'crush 0.104.0' },
  claude: { form: 'separator', checked: 'Claude Code 2.1.322' },
  cline: { form: 'leading-space', checked: 'cline 3.0.76' },
  codebuddy: { form: 'separator', checked: 'codebuddy 2.188.1' },
  codebuff: { form: 'separator', checked: 'not checked: the service has shut down' },
  codex: { form: 'separator', checked: 'codex-cli 0.171.0' },
  commandcode: { form: 'separator', checked: 'command-code 1.94.0' },
  continue: { form: 'separator', checked: 'cn 1.5.47' },
  copilot: { form: 'joined', checked: 'copilot 1.0.119' },
  cursor: { form: 'separator', checked: 'cursor-agent 2026.12.02' },
  devin: { form: 'separator', checked: 'devin' },
  droid: { form: 'separator', checked: 'droid 1.26.0' },
  goose: { form: 'joined', checked: 'goose 1.61.1' },
  grok: { form: 'separator', checked: 'grok 1.0.100' },
  hermes: { form: 'joined', checked: 'hermes 0.23.6' },
  junie: { form: 'as-is', checked: 'junie 26.11.4' },
  kilocode: { form: 'joined', checked: 'kilo 7.8.40' },
  kiro: { form: 'separator', checked: 'kiro-cli' },
  mimocode: { form: 'joined', checked: 'mimo 0.1.18' },
  mistral: { form: 'separator', checked: 'vibe 3.2.0' },
  'oh-my-pi': { form: 'leading-space', checked: 'omp 19.4.1' },
  opencode: { form: 'joined', checked: 'opencode 1.19.6' },
  pi: { form: 'separator', checked: 'pi 1.8.0' },
  'prime-agent': { form: 'separator', checked: 'prime-agent 0.10.7' },
  qoder: { form: 'joined', checked: 'qodercli 1.1.105', joinedTo: '--prompt-interactive' },
  qwen: { form: 'joined', checked: 'qwen 0.29.3' },
  rovo: { form: 'none', checked: 'the command passes no initial prompt' },
};

const argvAgents = pluginRegistry
  .getAll()
  .filter((plugin) => ['argv', 'stdin-pipe'].includes(plugin.capabilities.prompt?.kind ?? ''))
  .map((plugin) => plugin.metadata.id)
  .sort();

/**
 * How each agent carries a prompt that does not start with `-`: the arguments right before the
 * prompt, a stdin pipe, or nothing.
 */
const PLAIN_FORMS: Record<string, string[] | 'stdin' | 'none'> = {
  amp: 'stdin',
  antigravity: ['-i'],
  auggie: [],
  autohand: ['-p'],
  bob: ['--'],
  charm: [],
  claude: [],
  cline: [],
  codebuddy: [],
  codebuff: [],
  codex: [],
  commandcode: [],
  continue: [],
  copilot: ['-i'],
  cursor: [],
  devin: ['--'],
  droid: [],
  freebuff: 'none',
  goose: ['-t'],
  grok: [],
  hermes: ['-q'],
  jules: 'none',
  junie: ['--task'],
  kilocode: ['--prompt'],
  kimi: 'none',
  kiro: [],
  letta: 'none',
  mimocode: ['--prompt'],
  mistral: [],
  muse: 'none',
  'oh-my-pi': [],
  opencode: ['--prompt'],
  pi: [],
  'prime-agent': [],
  qoder: [],
  qwen: ['-i'],
  rovo: 'none',
  zero: 'none',
};
const REF = 'reference prompt';

const promptAgents = pluginRegistry
  .getAll()
  .filter((plugin) => plugin.behavior.prompt)
  .map((plugin) => plugin.metadata.id)
  .sort();

/** A prompt with text in it that does not start with `-`. */
const plainPrompt = fc
  .string({ unit: 'grapheme', minLength: 1, maxLength: 24 })
  .filter((text) => !text.startsWith('-') && text.trim() !== '' && text !== REF);

const MARK = 'ⓅⓅ';
const lead = fc.constantFrom(
  '',
  '-',
  '- ',
  '--',
  '---',
  '-f ',
  '--flag ',
  '--flag',
  '-- ',
  '-f=',
  '--other '
);
const prompt = fc
  .tuple(lead, fc.string({ unit: 'grapheme', maxLength: 16 }), fc.boolean())
  // The prompt may also be only dashes, with the mark after a space.
  .map(([start, rest, onlyDashes]) =>
    onlyDashes ? `${start || '-'}` : `${start}${MARK}${rest}`.trim()
  )
  .filter((text) => text.length > 0);

/** Flags in a parsed command line, the way a standard parser reads it. */
function isOption(args: string[], index: number): boolean {
  const separator = args.indexOf('--');
  if (separator !== -1 && index > separator) return false;
  return args[index].startsWith('-');
}

describe('initial prompt forms', () => {
  it('lists every agent that takes its prompt on the command line, with a checked form', () => {
    expect(Object.keys(FORMS).sort()).toEqual(argvAgents);
    for (const entry of Object.values(FORMS)) expect(entry.checked).not.toBe('PENDING');
  });

  it.each(argvAgents.filter((id) => !['none'].includes(FORMS[id]?.form ?? 'none')))(
    '%s delivers every prompt as the prompt',
    (id) => {
      const { form, joinedTo } = FORMS[id];
      const plugin = pluginRegistry.get(id)!;
      const capability = plugin.capabilities.prompt;
      const flag = capability.kind === 'argv' ? (capability.flag ?? '') : '';
      fc.assert(
        fc.property(
          prompt,
          fc.boolean(),
          fc.constantFrom<string[] | undefined>(undefined, ['--verbose']),
          (text, autoApprove, extraArgs) => {
            const ctx: CommandContext = {
              cli: 'agent',
              autoApprove,
              initialPrompt: text,
              sessionId: '0b5c8a3e-1d2f-4a6b-9c7d-8e9f0a1b2c3d',
              isResuming: false,
              model: '',
              extraArgs,
            };
            const { args } = plugin.behavior.prompt!.buildCommand(ctx);
            const expected = !text.startsWith('-')
              ? text
              : form === 'joined'
                ? `${joinedTo ?? flag}=${text}`
                : form === 'leading-space'
                  ? ` ${text}`
                  : text;
            const at = args.lastIndexOf(expected);
            expect(at, JSON.stringify(args)).toBeGreaterThanOrEqual(0);
            if (expected === text && flag !== '' && flag !== '--') {
              // A flag's value: the word right after the flag, whatever it starts with.
              expect(args[at - 1]).toBe(flag);
              if (text.startsWith('-')) expect(form).toBe('as-is');
            } else if (form !== 'joined') {
              expect(isOption(args, at), JSON.stringify(args)).toBe(false);
            }
          }
        )
      );
    }
  );

  it('lists the plain form of every agent with a prompt', () => {
    expect(Object.keys(PLAIN_FORMS).sort()).toEqual(promptAgents);
  });

  it.each(promptAgents)('%s passes a prompt without a leading dash in its plain form', (id) => {
    const plugin = pluginRegistry.get(id)!;
    const plain = PLAIN_FORMS[id];
    fc.assert(
      fc.property(
        plainPrompt,
        fc.boolean(),
        fc.constantFrom<string[] | undefined>(undefined, ['--verbose']),
        fc.constantFrom('', 'model-a'),
        (text, autoApprove, extraArgs, model) => {
          const base: CommandContext = {
            cli: 'agent',
            autoApprove,
            sessionId: '0b5c8a3e-1d2f-4a6b-9c7d-8e9f0a1b2c3d',
            isResuming: false,
            model,
            extraArgs,
          };
          const without = plugin.behavior.prompt!.buildCommand(base);
          const command = plugin.behavior.prompt!.buildCommand({ ...base, initialPrompt: text });
          if (plain === 'none') {
            expect(command).toEqual(without);
          } else if (plain === 'stdin') {
            expect(command).toEqual(wrapWithStdinPipe(without, text));
          } else {
            // The prompt and its flag stand where a reference prompt and its flag stand, and
            // every other argument is the same.
            const reference = plugin.behavior.prompt!.buildCommand({ ...base, initialPrompt: REF });
            const at = reference.args.indexOf(REF);
            expect(reference.args.slice(at - plain.length, at + 1)).toEqual([...plain, REF]);
            expect(command).toEqual({
              ...reference,
              args: reference.args.map((arg, index) => (index === at ? text : arg)),
            });
          }
        }
      )
    );
  });
});
