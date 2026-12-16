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
  jcode: 'none',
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

/**
 * Small parser fixtures, one per way the agents' command-line parsers read the forms above. Each
 * models only what decides where a prompt lands: options start with `-`, `--` ends them, an option
 * that takes a value takes `=value` or the next word, and anything else is a positional word.
 * - `shortEquals`: what `-x=value` gives: the value, or the value with its `=`.
 * - `dashValue`: whether an option's value may be a next word that starts with `-`.
 */
type Parser = { shortEquals: 'value' | 'keeps-equals'; dashValue: boolean; modelledOn: string };
const PARSERS = {
  commander: {
    shortEquals: 'keeps-equals',
    dashValue: false,
    modelledOn: 'commander, as in Claude Code 2.1.322, autohand-cli 0.9.13 and qodercli 1.1.105',
  },
  yargs: {
    shortEquals: 'value',
    dashValue: false,
    modelledOn: 'yargs-parser, as in qwen 0.29.3, opencode 1.19.6, kilo 7.8.40 and mimo 0.1.18',
  },
  clap: {
    shortEquals: 'value',
    dashValue: false,
    modelledOn: 'clap 4, as in codex-cli 0.171.0, goose 1.61.1 and copilot 1.0.119',
  },
  argparse: {
    shortEquals: 'value',
    dashValue: false,
    modelledOn: 'Python argparse, as in hermes 0.23.6 (hermes_cli/_parser.py)',
  },
  clikt: {
    shortEquals: 'value',
    dashValue: true,
    modelledOn: 'Clikt, as in junie 26.11.4: an option with a value takes the next word',
  },
  getopt: {
    shortEquals: 'keeps-equals',
    dashValue: false,
    modelledOn: 'POSIX utility syntax (guideline 10: `--` ends options), for the other agents',
  },
} satisfies Record<string, Parser>;

/**
 * The parser fixture for each agent with a dash-safe form. `trims` marks a CLI that trims the
 * prompt it reads (cline 3.0.76), so a leading space does not reach the agent. `prompt` lists the
 * options the CLI defines as the prompt, which it reads like the prompt flag or positional prompt
 * (autohand-cli 0.9.13: `-p, --prompt`; qodercli 1.1.105: `--prompt-interactive`).
 */
const AGENT_PARSERS: Record<
  string,
  { parser: keyof typeof PARSERS; trims?: boolean; prompt?: string[] }
> = {
  antigravity: { parser: 'getopt' },
  autohand: { parser: 'commander', prompt: ['-p', '--prompt'] },
  claude: { parser: 'commander' },
  cline: { parser: 'commander', trims: true },
  codex: { parser: 'clap' },
  copilot: { parser: 'clap' },
  goose: { parser: 'clap' },
  hermes: { parser: 'argparse' },
  junie: { parser: 'clikt' },
  kilocode: { parser: 'yargs' },
  mimocode: { parser: 'yargs' },
  'oh-my-pi': { parser: 'getopt' },
  opencode: { parser: 'yargs' },
  qoder: { parser: 'commander', prompt: ['--prompt-interactive'] },
  qwen: { parser: 'yargs' },
};

type Parsed = { options: string[]; positionals: string[] };

/**
 * Parses `args` the way `parser` does. `valueFlags` take a value; any other option must be one of
 * `known` and takes none. Returns an error message for a command line the parser rejects.
 */
function parse(
  args: string[],
  parser: Parser,
  known: Set<string>,
  valueFlags: Set<string>
): Parsed | string {
  const options: string[] = [];
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const long = arg.startsWith('--');
    const eq = arg.indexOf('=');
    let name = eq === -1 ? arg : arg.slice(0, eq);
    let value: string | undefined;
    if (eq !== -1)
      value = long || parser.shortEquals === 'value' ? arg.slice(eq + 1) : arg.slice(eq);
    if (!long && eq === -1 && arg.length > 2) {
      name = arg.slice(0, 2);
      value = arg.slice(2);
    }
    if (valueFlags.has(name)) {
      if (value === undefined) {
        const next = args[i + 1];
        if (next === undefined || (next.startsWith('-') && !parser.dashValue)) {
          return `${name} has no value`;
        }
        value = next;
        i++;
      }
      options.push(`${name}=${value}`);
    } else if (!known.has(name) || value !== undefined) {
      return `unknown option ${arg}`;
    } else {
      options.push(name);
    }
  }
  return { options, positionals };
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

  it('has a parser fixture for every agent with a dash-safe form', () => {
    const dashSafe = argvAgents.filter((id) => !['separator', 'none'].includes(FORMS[id].form));
    for (const id of dashSafe) expect(AGENT_PARSERS[id], id).toBeDefined();
  });

  it.each(argvAgents.filter((id) => FORMS[id].form !== 'none'))(
    "%s's prompt is read as the prompt by a parser modelled on its CLI",
    (id) => {
      const { form } = FORMS[id];
      const {
        parser: parserName,
        trims,
        prompt: promptOptions = [],
      } = AGENT_PARSERS[id] ?? { parser: 'getopt' };
      const parser = PARSERS[parserName];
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
              sessionId: '0b5c8a3e-1d2f-4a6b-9c7d-8e9f0a1b2c3d',
              isResuming: false,
              model: '',
              extraArgs,
            };
            // The same launch with a plain reference prompt gives the options and their values.
            const reference = plugin.behavior.prompt!.buildCommand({ ...ctx, initialPrompt: REF });
            const args = plugin.behavior.prompt!.buildCommand({ ...ctx, initialPrompt: text }).args;
            const options = reference.args.filter((a) => a.startsWith('-') && a !== '--');
            const name = (arg: string) => arg.split('=')[0];
            const known = new Set(options.map(name));
            const valueFlags = new Set(
              reference.args
                .filter((a, i) => {
                  if (!a.startsWith('-') || a === '--') return false;
                  const next = reference.args[i + 1];
                  // Before the reference prompt only the declared prompt flag takes a value.
                  if (next === REF) return a === flag;
                  return a.includes('=') || (next !== undefined && !next.startsWith('-'));
                })
                .map(name)
            );
            // The declared prompt flag always takes a value, whatever the launch puts after it.
            if (flag !== '' && flag !== '--') valueFlags.add(flag);
            if (FORMS[id].joinedTo) valueFlags.add(FORMS[id].joinedTo!);
            const expectedParse = parse(reference.args, parser, known, valueFlags);
            const parsed = parse(args, parser, known, valueFlags);
            expect(typeof expectedParse, String(expectedParse)).toBe('object');
            expect(typeof parsed, `${String(parsed)} in ${JSON.stringify(args)}`).toBe('object');
            // The prompt stands where the reference prompt stands, as the agent receives it.
            const leadingSpace = form === 'leading-space' && text.startsWith('-') && !trims;
            const received = leadingSpace ? ` ${text}` : text;
            // An option the CLI defines as the prompt reads like the positional prompt.
            const read = (result: Parsed, prompt: string): Parsed => {
              const isPrompt = (o: string) => promptOptions.includes(name(o));
              const words = [
                ...result.positionals,
                ...result.options.filter(isPrompt).map((o) => o.slice(name(o).length + 1)),
              ];
              return {
                options: result.options
                  .filter((o) => !isPrompt(o))
                  .map((o) => (o.endsWith(`=${prompt}`) ? `${name(o)}=<prompt>` : o)),
                positionals: words.map((w) => (w === prompt ? '<prompt>' : w)),
              };
            };
            const asReceived = (result: Parsed): Parsed =>
              trims
                ? {
                    options: result.options.map((o) => o.replace(/=\s+/, '=')),
                    positionals: result.positionals.map((w) => w.trimStart()),
                  }
                : result;
            expect(read(asReceived(parsed as Parsed), received), JSON.stringify(args)).toEqual(
              read(expectedParse as Parsed, REF)
            );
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
