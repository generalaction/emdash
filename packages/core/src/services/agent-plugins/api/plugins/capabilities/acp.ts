import type { Readable, Writable } from 'node:stream';
import type {
  CancelNotification,
  Client,
  ClientCapabilities,
  CreateTerminalRequest,
  CloseSessionRequest,
  CloseSessionResponse,
  InitializeRequest,
  InitializeResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  SetSessionModeRequest,
  SetSessionModeResponse,
} from '@agentclientprotocol/sdk';
import { definePluginCapability } from '@emdash/shared/plugins';
import z from 'zod';
import type { EnrichHook } from '#primitives/acp-transcript/api';
import type { CommandSpec } from '#primitives/exec/api';

export type AcpSpawnContext = {
  /** Absolute path to the worktree / task directory. */
  cwd: string;
  /** Environment variables to pass to the spawned process. */
  env: Record<string, string>;
  /** Absolute path to the resolved host CLI binary (mirrors prompt's CommandContext.cli). */
  cli: string;
};

export type AcpSpawnResult = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};

/** Stdio of a process the APP has already spawned and owns. */
export interface AcpProcessIo {
  stdin: Writable;
  stdout: Readable;
}

/**
 * Narrow agent surface the manager calls. ClientSideConnection satisfies this
 * structurally — only the methods emdash actually uses are required here.
 */
export interface AcpAgentApi {
  /**
   * Aborts when the connection closes. The SDK rejects a request made after that without
   * writing it, so a prompt sent while this is aborted never reached the agent.
   */
  readonly signal?: AbortSignal;
  initialize(params: InitializeRequest): Promise<InitializeResponse>;
  newSession(params: NewSessionRequest): Promise<NewSessionResponse>;
  /** Optional — only available when the agent advertises the `loadSession` capability. */
  loadSession?(params: LoadSessionRequest): Promise<LoadSessionResponse>;
  prompt(params: PromptRequest): Promise<PromptResponse>;
  cancel(params: CancelNotification): Promise<void>;
  /** Optional — only available when the agent advertises the `setSessionConfigOption` capability. */
  setSessionConfigOption?(
    params: SetSessionConfigOptionRequest
  ): Promise<SetSessionConfigOptionResponse>;
  /** Optional — only available when the agent advertises the `session.setMode` capability. */
  setSessionMode?(params: SetSessionModeRequest): Promise<SetSessionModeResponse>;
  /** Optional — only available when the agent advertises the `session.close` capability. */
  closeSession?(params: CloseSessionRequest): Promise<CloseSessionResponse | void>;
}

/** The manager supplies this factory; the plugin forwards it into ClientSideConnection. */
export type AcpClientFactory = (agent: AcpAgentApi) => Client;

/**
 * Client capabilities a provider may add to the shared `initialize` handshake.
 * The shared fields (`fs`, `terminal`, `session`) stay runtime-owned.
 */
export type AcpExtraClientCapabilities = Omit<
  ClientCapabilities,
  'fs' | 'terminal' | 'session' | 'subagents'
>;

export interface IAcpBehavior {
  /**
   * Pure description of how to spawn the agent adapter process.
   * The APP spawns it and retains the ChildProcess handle for graceful cleanup.
   */
  buildSpawn(ctx: AcpSpawnContext): AcpSpawnResult;

  /**
   * Wrap an app-owned process's stdio into an ACP client connection.
   * The plugin owns adapter/SDK wiring; the app owns the process lifecycle.
   */
  connect(io: AcpProcessIo, toClient: AcpClientFactory): AcpAgentApi;

  /**
   * Optional enrichment hook run in the main process after baseline ACP
   * SessionUpdate decoding. Receives the already-decoded NormalizedEvent and
   * the original raw SessionUpdate so implementations can promote vendor-specific
   * `_meta` fields (e.g. `_meta.claudeCode.parentToolUseId`) into first-class
   * normalized fields such as `parentToolCallId`.
   *
   * Omit for standard-ACP passthrough — the core reducer handles baseline decoding.
   */
  enrich?: EnrichHook;

  /**
   * Called when a session is torn down, once with its ACP session id and once with its
   * conversation id: the scopes `enrich` received for it. Drop any per-scope state.
   */
  forgetSession?: (scope: string) => void;

  /**
   * Extra client capabilities this provider's adapter receives in `initialize`.
   * They are merged under the shared handshake, so a provider can add a capability
   * but never change the runtime-owned fields.
   * Omit to send exactly the shared handshake.
   */
  clientCapabilities?: AcpExtraClientCapabilities;

  /**
   * When the agent starts option `id` at `from`, switch it to `to` (for example from a
   * permission mode that acts without asking to one that asks) for a brand-new session whose
   * conversation has not chosen the option. Any other starting value, such as one the user
   * configured in the agent's own settings, is kept, and so is the mode of a loaded session
   * without such a choice. A saved choice the agent no longer offers is replaced by `to` in
   * any session, whatever the agent started in, and `to` is saved as the conversation's
   * choice. Skipped when the agent does not offer `to`.
   */
  newSessionDefaults?: ReadonlyArray<{
    readonly id: string;
    readonly from: string | boolean;
    readonly to: string | boolean;
  }>;

  /** Recognize provider-specific proof that session/load's requested session is missing. */
  isSessionNotFound?(error: unknown, sessionId: string): boolean;

  /** The running prompt failed because its session ended, not because the prompt was refused. */
  isPromptSessionTerminated?(error: unknown): boolean;

  /** Adapt provider terminal semantics; omitted means literal executable + argv. */
  terminalCommand?(request: Pick<CreateTerminalRequest, 'command' | 'args'>): CommandSpec;
}

/**
 * Describes whether a provider supports the Agent Client Protocol (ACP) transport.
 * Defaults to `{ kind: 'none' }` so existing plugins need not declare it.
 */
export const acpCapability = definePluginCapability<IAcpBehavior>()(
  'acp',
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }),
    z.object({ kind: z.literal('supported') }),
  ]),
  { kind: 'none' },
  {
    requiresBehavior: (descriptor) => descriptor.kind === 'supported',
  }
);
