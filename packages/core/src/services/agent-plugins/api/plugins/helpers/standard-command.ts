import { homedir } from 'node:os';
import { join } from 'node:path';

import { formatCommandLine, quoteArg } from '#primitives/exec/api';
import type {
  AgentCommand,
  CommandContext,
} from '#services/agent-plugins/api/plugins/capabilities/prompt';

/** Wrap a command with stdin pipe delivery for an initial prompt. */
export function wrapWithStdinPipe(cmd: AgentCommand, prompt: string): AgentCommand {
  const agentLine = formatCommandLine(cmd, 'posix');
  const shellLine = `printf '%s\n' ${quoteArg(prompt, 'posix')} | ${agentLine}`;
  return { command: 'bash', args: ['-c', shellLine], env: cmd.env };
}

/**
 * Spec for standard command building; mirrors `AgentProviderDefinition` fields
 * but typed for use in buildStandardCommand.
 */
export type StandardCommandSpec = {
  /** Args always appended after the binary. */
  defaultArgs?: string[];
  /** Flag for auto-approve mode, e.g. '--dangerously-skip-permissions'. */
  autoApproveFlag?: string;
  /**
   * Flag for initial prompt, e.g. '-i' or '--prompt'. Empty string = positional
   * (prompt appended as last arg without a flag). Leave undefined to skip prompt injection.
   */
  initialPromptFlag?: string;
  /**
   * How a prompt that starts with `-` is passed. By default it is always delivered as the prompt: a
   * positional prompt follows `--`, and a flag's value is joined to the flag (`--prompt=…`), the
   * forms command-line parsers read as the end of options and as a flag's value. A provider whose
   * CLI was checked to need another form says so here, with the reason: `{ joinedTo }` joins it to
   * that flag instead (`--prompt=…`); `'leading-space'` starts it with one space; `'as-is'` passes
   * it unchanged. Other prompts are always passed as they are, after `initialPromptFlag`.
   */
  promptForm?: { joinedTo: string } | 'leading-space' | 'as-is';
  /** Whether the initial prompt should be delivered via stdin pipe instead of CLI args. */
  initialPromptViaStdinPipe?: boolean;
  /**
   * Flag for session resume, e.g. '--resume'. When isResuming and sessionId is set,
   * the session ID is appended after this flag. When sessionIdOnResumeOnly is true and
   * we are resuming without a sessionId, `resumeWithoutSessionFlag` is used.
   */
  resumeFlag?: string;
  /**
   * Flag for passing a session ID, e.g. '--session-id'. On fresh sessions (non-resuming),
   * the emdash session UUID is passed. On resume sessions, `resumeFlag` is used instead.
   * If both are the same flag (e.g. grok/copilot), set sessionIdOnResumeOnly=true.
   */
  sessionIdFlag?: string;
  /** Only pass sessionId when resuming, not on fresh sessions. */
  sessionIdOnResumeOnly?: boolean;
  /** Resume flag used when sessionIdOnResumeOnly=true but sessionId is absent (no stored session yet). */
  resumeWithoutSessionFlag?: string;
  /** A flag appended when starting a fresh conversation (e.g. letta's --new). */
  newConversationFlag?: string;
  /** When true, skip auto-approve flag on resume (kimi special case). */
  omitAutoApproveOnResume?: boolean;
  /** List of singleton flags to deduplicate (keep first occurrence only). */
  deduplicateFlags?: string[];
  /** Validate a session ID before using it for resume (e.g. opencode needs 'ses' prefix). */
  validateSessionId?: (id: string) => boolean;
  /** Extra static env vars to inject (on top of ctx env). */
  extraEnv?: Record<string, string>;
  /**
   * CLI flag for model selection, e.g. '--model' or '-m'.
   * When ctx.model is non-empty, appendFlagValue(args, modelFlag, ctx.model) is called.
   * Supports both '--flag value' and '--flag=value' forms via appendFlagValue.
   */
  modelFlag?: string;
  /**
   * Env var used to point the provider at a per-session database file, e.g.
   * 'OPENCODE_DB'. When set and ctx.sessionId is present, the env var is set to
   * `<sessionDbBase>/<sessionId>.db`, isolating this session's database from
   * concurrent sessions that share the provider's default database. Only the
   * database path is overridden: credentials and config stay in the provider's
   * shared data/config directories.
   */
  sessionDbEnv?: string;
  /**
   * Base directory for per-session database files. Defaults to the provider's
   * data directory (see defaultSessionDbBase).
   */
  sessionDbBase?: string;
};

/**
 * Build a standard AgentCommand from a CommandContext, applying the spec's flag patterns.
 * Handles: defaultArgs, resume/session flags, auto-approve, prompt delivery, and per-session database.
 */
export function buildStandardCommand(ctx: CommandContext, spec: StandardCommandSpec): AgentCommand {
  const args: string[] = [];
  const env: Record<string, string> = { ...spec.extraEnv };

  // Default args (e.g. goose's ['run', '-s'])
  if (spec.defaultArgs?.length) {
    args.push(...spec.defaultArgs);
  }

  // Session / resume logic.
  // For sessionIdOnResumeOnly providers, use only the provider-native session id.
  // If providerSessionId is absent, validSessionId will be undefined → fallback flags apply.
  // For all other providers, the emdash session UUID (sessionId) is used, unless a
  // resume carries a provider-reported session id that differs from it (the process
  // switched sessions, e.g. Claude's in-session `/resume`); then that id is resumed.
  const capturedSessionId =
    ctx.isResuming && ctx.providerSessionId && ctx.providerSessionId !== ctx.sessionId
      ? ctx.providerSessionId
      : undefined;
  const rawSessionId = spec.sessionIdOnResumeOnly
    ? ctx.providerSessionId
    : (capturedSessionId ?? ctx.sessionId);
  const hasSessionId = !!rawSessionId;
  const validSessionId =
    hasSessionId && spec.validateSessionId
      ? spec.validateSessionId(rawSessionId!)
        ? rawSessionId!
        : undefined
      : rawSessionId;

  if (ctx.isResuming) {
    if (spec.resumeFlag) {
      if (spec.sessionIdFlag && validSessionId) {
        // resumeFlag takes the session ID (e.g. '--resume <id>' or '--conversation=<id>')
        appendFlagValue(args, spec.resumeFlag, validSessionId);
      } else if (spec.sessionIdFlag && !spec.sessionIdOnResumeOnly) {
        // Use emdash UUID
        appendFlagValue(args, spec.resumeFlag, ctx.sessionId!);
      } else if (spec.resumeWithoutSessionFlag) {
        args.push(...splitFlag(spec.resumeWithoutSessionFlag));
      } else {
        args.push(...splitFlag(spec.resumeFlag));
      }
    }
  } else {
    // Fresh session
    if (spec.sessionIdFlag && !spec.sessionIdOnResumeOnly && ctx.sessionId) {
      appendFlagValue(args, spec.sessionIdFlag, ctx.sessionId);
    } else if (spec.newConversationFlag) {
      args.push(spec.newConversationFlag);
    }
  }

  // Per-session database — isolate this session's database file so concurrent
  // sessions do not contend on the provider's shared database. The path is
  // derived deterministically from the emdash sessionId, so a conversation
  // created under this scheme resumes against the same database file.
  if (spec.sessionDbEnv && ctx.sessionId) {
    const base = spec.sessionDbBase ?? defaultSessionDbBase();
    env[spec.sessionDbEnv] = join(base, `${ctx.sessionId}.db`);
  }

  // Auto-approve
  const skipAutoApprove = spec.omitAutoApproveOnResume && ctx.isResuming;
  if (ctx.autoApprove && spec.autoApproveFlag && !skipAutoApprove) {
    args.push(...splitFlag(spec.autoApproveFlag));
  }

  // Model selection
  if (spec.modelFlag && ctx.model) {
    appendFlagValue(args, spec.modelFlag, ctx.model);
  }

  // User extra args
  if (ctx.extraArgs?.length) {
    args.push(...ctx.extraArgs);
  }

  // Initial prompt — only on fresh sessions
  const promptArgs: string[] = [];
  if (!ctx.isResuming && ctx.initialPrompt) {
    if (spec.initialPromptViaStdinPipe) {
      // Handled later by caller via wrapWithStdinPipe
    } else if (spec.initialPromptFlag !== undefined) {
      promptArgs.push(
        ...promptArguments(ctx.initialPrompt, spec.initialPromptFlag, spec.promptForm)
      );
    }
  }

  // Only options are deduplicated: a prompt equal to one of them is still the prompt.
  const finalArgs = [
    ...(spec.deduplicateFlags?.length ? dedupeFlags(args, spec.deduplicateFlags) : args),
    ...promptArgs,
  ];

  const command: AgentCommand = { command: ctx.cli, args: finalArgs, env };

  // Wrap with stdin pipe if needed
  if (!ctx.isResuming && ctx.initialPrompt && spec.initialPromptViaStdinPipe) {
    return wrapWithStdinPipe(command, ctx.initialPrompt);
  }

  return command;
}

/**
 * The arguments that deliver `prompt` after `flag` ('' for a positional prompt), in the dash-safe
 * form unless `form` says otherwise. See `StandardCommandSpec.promptForm`. Providers that build
 * their command by hand use it too.
 */
export function promptArguments(
  prompt: string,
  flag: string,
  form?: StandardCommandSpec['promptForm']
): string[] {
  const flagArgs = splitFlag(flag);
  if (!prompt.startsWith('-') || form === 'as-is') return [...flagArgs, prompt];
  if (form === 'leading-space') return [...flagArgs, ` ${prompt}`];
  if (form !== undefined) return [`${form.joinedTo}=${prompt}`];
  const last = flagArgs[flagArgs.length - 1];
  // A positional prompt, or one after a `--` flag, follows the end of options.
  if (last === undefined || last === '--') return [...flagArgs.slice(0, -1), '--', prompt];
  return [...flagArgs.slice(0, -1), `${last}=${prompt}`];
}

/**
 * Default per-session database directory: the provider data directory
 * ($XDG_DATA_HOME/opencode, or ~/.local/share/opencode), resolved in code.
 * Resolving here — rather than passing a literal '$HOME/...' argument —
 * ensures the path is expanded regardless of how the command is launched
 * (direct spawn vs shell-quoted).
 */
function defaultSessionDbBase(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME;
  if (xdgDataHome) {
    return join(xdgDataHome, 'opencode');
  }
  return join(homedir(), '.local', 'share', 'opencode');
}

function splitFlag(flag: string): string[] {
  return flag.split(/\s+/).filter(Boolean);
}

function appendFlagValue(args: string[], flag: string, value: string): void {
  if (flag.endsWith('=')) {
    args.push(`${flag}${value}`);
  } else {
    args.push(...splitFlag(flag), value);
  }
}

function dedupeFlags(args: string[], flags: string[]): string[] {
  const singletons = new Set(flags);
  const seen = new Set<string>();
  return args.filter((arg) => {
    if (!singletons.has(arg)) return true;
    if (seen.has(arg)) return false;
    seen.add(arg);
    return true;
  });
}
