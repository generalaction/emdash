import type { AgentCommand, CommandContext } from '@emdash/core/services/agent-plugins/api/plugins';

export function buildOmhCommand(ctx: CommandContext): AgentCommand {
  const args: string[] = [];
  if (ctx.isResuming) {
    args.push('--resume');
    if (ctx.providerSessionId) args.push(ctx.providerSessionId);
  }
  if (ctx.extraArgs) args.push(...ctx.extraArgs);
  return { command: ctx.cli, args, env: {} };
}
