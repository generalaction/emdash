import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { EnrichHook, NormalizedEvent } from '@emdash/core/runtimes/acp/api';

/**
 * Claude-specific enrichment of a baseline `NormalizedEvent`.
 *
 * The Claude ACP adapter stamps subagent child updates with
 * `_meta.claudeCode.parentToolUseId` to indicate that a tool call was produced
 * by a nested agent (Task/Agent tool). This function promotes that value to the
 * first-class `parentToolCallId` field so downstream consumers never need to
 * know about `claudeCode`.
 *
 * The adapter reports a subagent's lifecycle as an ACP `subagent_update` whose
 * `sessionId` is the agent's task id (the same id an async launch response carries
 * as `agentId`). The baseline decoder handles it as a subagent session.
 */
export function enrichClaudeUpdate(
  update: NormalizedEvent,
  raw: SessionUpdate,
  context?: Parameters<EnrichHook>[2]
): NormalizedEvent {
  const mcpFailure = mcpServerStatusFailure(update, raw);
  if (mcpFailure) return mcpFailure;

  if (update.kind === 'message' && update.role === 'user') {
    if (update.promptId || update.attachments?.length) return update;
    if (isLocalCommandChunk(update.text.trim())) return { kind: 'ignored' };
    return update;
  }

  if (update.kind !== 'tool_call' && update.kind !== 'tool_update') return update;
  const normalizedUpdate =
    (update.kind === 'tool_call' || update.kind === 'tool_update') &&
    isCommandDescriptionEcho(update, raw)
      ? withoutOutputText(update)
      : update;

  const parentToolUseId = (
    raw._meta as { claudeCode?: { parentToolUseId?: unknown } } | null | undefined
  )?.claudeCode?.parentToolUseId;

  const parentPatch =
    typeof parentToolUseId === 'string' ? { parentToolCallId: parentToolUseId } : {};
  const outputPatch =
    normalizedUpdate.outputText === undefined && rawOutputText(raw) !== undefined
      ? { outputText: rawOutputText(raw)! }
      : {};

  if (claudeToolName(raw) === 'Agent') {
    const asyncLaunch = parseAsyncLaunch(raw);
    return {
      kind: 'subagent',
      operation: normalizedUpdate.kind === 'tool_call' ? 'start' : 'update',
      toolCallId: normalizedUpdate.toolCallId,
      title: agentTitle(
        context?.scope ?? '',
        normalizedUpdate.toolCallId,
        asyncLaunch?.description ?? agentInputSummary(raw) ?? normalizedUpdate.title
      ),
      status: asyncLaunch ? 'in_progress' : (normalizedUpdate.status ?? null),
      parentToolCallId: parentPatch.parentToolCallId ?? normalizedUpdate.parentToolCallId,
      inputSummary: agentInputSummary(raw),
      ...(asyncLaunch ? { background: true } : {}),
      ...(asyncLaunch?.agentId !== undefined ? { agentId: asyncLaunch.agentId } : {}),
      ...(asyncLaunch?.outputFile !== undefined ? { outputFile: asyncLaunch.outputFile } : {}),
    };
  }

  if (!parentPatch.parentToolCallId && outputPatch.outputText === undefined)
    return normalizedUpdate;
  return { ...normalizedUpdate, ...parentPatch, ...outputPatch };
}

type ClaudeMeta = {
  claudeCode?: {
    parentToolUseId?: unknown;
    toolName?: unknown;
    toolResponse?: unknown;
    kind?: unknown;
    server?: unknown;
    servers?: unknown;
  };
};

/**
 * The adapter reports a client MCP server that failed to start or needs authentication as
 * an agent message (a quoted `**title:** description` line) tagged
 * `_meta.claudeCode.kind: 'mcpServerStatus'` with the server name(s), for clients without
 * the `session.notices` capability. It is a startup diagnostic, like Codex's, not part of
 * Claude's reply.
 */
function mcpServerStatusFailure(
  update: NormalizedEvent,
  raw: SessionUpdate
): NormalizedEvent | null {
  if (update.kind !== 'message' || update.role !== 'assistant') return null;
  const meta = claudeMeta(raw);
  if (meta?.kind !== 'mcpServerStatus') return null;
  const servers = Array.isArray(meta.servers)
    ? meta.servers.filter((name): name is string => typeof name === 'string' && name.length > 0)
    : typeof meta.server === 'string' && meta.server
      ? [meta.server]
      : [];
  if (servers.length === 0) return null;
  const text = update.text
    .split('\n')
    .map((line) => line.replace(/^\s*>\s?/, ''))
    .join('\n')
    .trim();
  // Keep the description after the bold label; fall back to the label itself.
  const match = /^\*\*([^*]+?):?\*\*:?\s*([\s\S]*)$/.exec(text);
  const error = (match?.[2] || match?.[1] || text).trim();
  return { kind: 'mcp_startup_failure', server: servers.join(', '), error };
}

type AsyncLaunch = {
  agentId: string;
  outputFile?: string;
  description?: string;
};

function claudeMeta(raw: SessionUpdate): ClaudeMeta['claudeCode'] | undefined {
  return (raw._meta as ClaudeMeta | null | undefined)?.claudeCode;
}

function claudeToolName(raw: SessionUpdate): string | null {
  const toolName = claudeMeta(raw)?.toolName;
  return typeof toolName === 'string' ? toolName : null;
}

/**
 * The adapter sends an Agent call's description once (as its title and in
 * `rawInput.description`); later updates, including the completion, omit it. The
 * transcript replaces a subagent row's title on every update, so remember the last
 * described title per tool call and reuse it, instead of relabelling the row "Agent".
 * The generic initial title "Task" is not a description. Titles are keyed by the
 * update's scope (its provider session, or the conversation when a stored transcript is
 * replayed) and tool call id, so a tool call id reused by another session starts fresh.
 *
 * The map is module-level, shared by every Claude conversation in the process, and
 * holds at most AGENT_TITLE_LIMIT (512) titles. Setting a title moves its call to the
 * newest position; past the limit, the oldest call's title is dropped. Nothing else
 * changes: an update that names its title still shows it, and only a later untitled
 * update for a dropped call shows "Agent" again, as it did before this map existed. A
 * session's titles are dropped when it is torn down (`forgetAgentTitles`).
 */
const AGENT_TITLE_LIMIT = 512;
const agentTitles = new Map<string, string>();

/** Drops the remembered agent titles of `scope` (a session that was torn down). */
export function forgetAgentTitles(scope: string): void {
  const prefix = `${scope}\u0000`;
  for (const key of [...agentTitles.keys()]) {
    if (key.startsWith(prefix)) agentTitles.delete(key);
  }
}

function agentTitle(
  scope: string,
  toolCallId: string,
  described: string | null | undefined
): string {
  const key = `${scope}\u0000${toolCallId}`;
  const title = described?.trim();
  if (title && title !== 'Task') {
    agentTitles.delete(key);
    agentTitles.set(key, title);
    if (agentTitles.size > AGENT_TITLE_LIMIT) {
      const oldest = agentTitles.keys().next().value;
      if (oldest !== undefined) agentTitles.delete(oldest);
    }
    return title;
  }
  if (title) return title;
  return agentTitles.get(key) ?? 'Agent';
}

function agentInputSummary(raw: SessionUpdate): string | undefined {
  const input = (raw as { rawInput?: { description?: unknown } }).rawInput;
  return typeof input?.description === 'string' ? input.description : undefined;
}

function isCommandDescriptionEcho(
  update: Extract<NormalizedEvent, { kind: 'tool_call' | 'tool_update' }>,
  raw: SessionUpdate
): boolean {
  if (raw.sessionUpdate !== 'tool_call' && raw.sessionUpdate !== 'tool_call_update') return false;
  const rawUpdate = raw as unknown as {
    title?: unknown;
    kind?: unknown;
    content?: unknown;
    rawInput?: { command?: unknown; description?: unknown } | null;
    rawOutput?: unknown;
  };
  const command = rawUpdate.rawInput?.command;
  const description = rawUpdate.rawInput?.description;
  return (
    rawUpdate.kind === 'execute' &&
    typeof command === 'string' &&
    typeof description === 'string' &&
    rawUpdate.title === command &&
    rawUpdate.rawOutput == null &&
    singleTextContent(rawUpdate.content) === description &&
    update.inputSummary === description &&
    update.outputText === description
  );
}

function singleTextContent(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const block = content[0] as { type?: unknown; content?: unknown };
  if (block.type !== 'content' || !block.content || typeof block.content !== 'object')
    return undefined;
  const payload = block.content as { type?: unknown; text?: unknown };
  return payload.type === 'text' && typeof payload.text === 'string' ? payload.text : undefined;
}

function withoutOutputText<
  T extends Extract<NormalizedEvent, { kind: 'tool_call' | 'tool_update' }>,
>(update: T): T {
  const result = { ...update };
  delete result.outputText;
  return result as T;
}

function parseAsyncLaunch(raw: SessionUpdate): AsyncLaunch | null {
  const response = claudeMeta(raw)?.toolResponse as
    | {
        isAsync?: unknown;
        status?: unknown;
        agentId?: unknown;
        outputFile?: unknown;
        description?: unknown;
      }
    | null
    | undefined;
  if (
    response?.isAsync === true &&
    response.status === 'async_launched' &&
    typeof response.agentId === 'string'
  ) {
    return {
      agentId: response.agentId,
      ...(typeof response.outputFile === 'string' ? { outputFile: response.outputFile } : {}),
      ...(typeof response.description === 'string' ? { description: response.description } : {}),
    };
  }

  const text = rawText(raw);
  if (!text.includes('Async agent launched successfully.')) return null;
  const agentId = /^agentId:\s+([^\s]+)/m.exec(text)?.[1];
  if (!agentId) return null;
  const outputFile = /^output_file:\s+(.+)$/m.exec(text)?.[1]?.trim();
  return {
    agentId,
    ...(outputFile ? { outputFile } : {}),
  };
}

function rawText(raw: SessionUpdate): string {
  const parts: string[] = [];
  const content = (raw as { content?: unknown; rawOutput?: unknown }).content;
  collectText(content, parts);
  collectText((raw as { rawOutput?: unknown }).rawOutput, parts);
  return parts.join('\n');
}

function rawOutputText(raw: SessionUpdate): string | undefined {
  const rawOutput = (raw as { rawOutput?: unknown }).rawOutput;
  return typeof rawOutput === 'string' && rawOutput.length > 0 ? rawOutput : undefined;
}

function collectText(value: unknown, parts: string[]): void {
  if (typeof value === 'string') {
    parts.push(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, parts);
    return;
  }
  const maybeText = (value as { text?: unknown }).text;
  if (typeof maybeText === 'string') parts.push(maybeText);
  collectText((value as { content?: unknown }).content, parts);
}

function isLocalCommandChunk(text: string): boolean {
  return (
    text.startsWith('<local-command-') ||
    (text.startsWith('<command-') &&
      text.includes('<command-name>') &&
      text.includes('</command-name>'))
  );
}
