import type {
  AgentAuthContext,
  AgentAuthStatus,
} from '@emdash/core/services/agent-plugins/api/plugins';
import { authenticatedFromEnv, outputFromExecError } from '../../helpers/auth';

const AUTH_STATUS_TIMEOUT_MS = 5_000;
const LOGGED_OUT_PATTERN = /not (authenticated|logged in|signed in)|login required|logged out/i;

type ExecErrorWithOutput = { code?: unknown; stdout?: unknown };

export async function claudeAuthStatus(ctx: AgentAuthContext): Promise<AgentAuthStatus> {
  const envStatus = authenticatedFromEnv(ctx, ['ANTHROPIC_API_KEY']);
  if (envStatus.kind === 'authenticated') return envStatus;

  try {
    const { stdout } = await ctx.exec(ctx.cli, ['auth', 'status'], {
      timeout: AUTH_STATUS_TIMEOUT_MS,
    });
    return { kind: 'authenticated', account: accountFromAuthStatus(stdout) };
  } catch (error) {
    const stdout =
      typeof (error as { stdout?: unknown })?.stdout === 'string'
        ? (error as { stdout: string }).stdout
        : '';
    const output = outputFromExecError(error);
    if (isExitCode(error, 1) && isAuthStatusResponse(stdout, output)) {
      return { kind: 'unauthenticated' };
    }
    return { kind: 'unknown' };
  }
}

function isExitCode(error: unknown, code: number): boolean {
  return (
    typeof error === 'object' && error !== null && (error as ExecErrorWithOutput).code === code
  );
}

function isAuthStatusResponse(stdout: string, output: string): boolean {
  if (parseAuthStatus(stdout)) return true;
  return LOGGED_OUT_PATTERN.test(output);
}

function accountFromAuthStatus(output: string): string | undefined {
  const status = parseAuthStatus(output);
  const oauthAccount = objectValue(status?.oauthAccount);
  return firstString(
    status?.email,
    status?.account,
    status?.accountEmail,
    oauthAccount?.emailAddress,
    oauthAccount?.email
  );
}

function parseAuthStatus(output: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(output);
    return objectValue(parsed);
  } catch {
    return null;
  }
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0);
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
