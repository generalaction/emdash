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
 * Provider-injected task envelopes become subagent updates when they carry an
 * explicit known status and tool identity, or passive notifications otherwise.
 * Unrecognized content remains a message for the renderer's literal fallback.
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
    const text = update.text.trim();
    const parsed = scanTaskFields(text);
    const notification = parsed ? taskUpdate(parsed.fields) : null;
    if (notification) {
      return {
        kind: 'subagent_update',
        agentId: notification.taskId,
        toolCallId: notification.toolUseId,
        status: notification.status,
        summary: notification.summary,
        outputFile: notification.outputFile,
      };
    }
    if (parsed && !parsed.hasUnknown) {
      return {
        kind: 'notification',
        title: parsed.fields.summary || 'Background task update',
        text: [
          parsed.fields.event,
          parsed.fields.status ? `Status: ${parsed.fields.status}` : undefined,
          parsed.fields.note,
          parsed.fields.result,
          parsed.fields['output-file'] ? `Output: ${parsed.fields['output-file']}` : undefined,
        ]
          .filter(Boolean)
          .join('\n\n'),
      };
    }
    // Incomplete/unknown envelopes stay visible as literal message content.
    if (text.startsWith('<task-notification>')) return update;
    if (isLocalCommandChunk(text)) return { kind: 'ignored' };
    return update;
  }

  if (update.kind !== 'tool_call' && update.kind !== 'tool_update') return update;
  const normalizedUpdate =
    update.kind === 'tool_update' && isCommandDescriptionEcho(update, raw)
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

type TaskNotification = {
  taskId: string;
  toolUseId: string;
  outputFile?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  summary?: string;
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
  update: Extract<NormalizedEvent, { kind: 'tool_update' }>,
  raw: SessionUpdate
): boolean {
  if (raw.sessionUpdate !== 'tool_call_update') return false;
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

function withoutOutputText(
  update: Extract<NormalizedEvent, { kind: 'tool_update' }>
): Extract<NormalizedEvent, { kind: 'tool_update' }> {
  const result = { ...update };
  delete result.outputText;
  return result;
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
  return text.startsWith('<local-command-') || text.includes('<command-name>');
}

export function parseTaskNotification(text: string): TaskNotification | null {
  const parsed = scanTaskFields(text);
  return parsed ? taskUpdate(parsed.fields) : null;
}

type TaskFields = Partial<
  Record<
    | 'task-id'
    | 'tool-use-id'
    | 'status'
    | 'summary'
    | 'event'
    | 'note'
    | 'result'
    | 'output-file'
    | 'usage',
    string
  >
>;

type ScannedTaskFields = {
  fields: TaskFields;
  hasUnknown: boolean;
};

const TASK_NOTIFICATION_TAG = 'task-notification';
const MAX_TASK_ELEMENT_DEPTH = 1024;

/** Scan one standalone envelope without interpreting leaf text as XML. */
function scanTaskFields(text: string): ScannedTaskFields | null {
  if (typeof text !== 'string') return null;
  const input = text.trim();
  const opening = parseTag(input, 0);
  if (
    !opening ||
    opening.kind !== 'open' ||
    opening.name !== TASK_NOTIFICATION_TAG ||
    input.slice(0, opening.end) !== `<${TASK_NOTIFICATION_TAG}>`
  ) {
    return null;
  }

  const fields: TaskFields = {};
  let hasUnknown = false;
  let sawFreeText = false;
  let cursor = opening.end;
  while (cursor < input.length) {
    cursor = skipWhitespace(input, cursor);
    if (cursor >= input.length) return null;

    const closing = parseClosingTag(input, cursor);
    if (closing?.name === TASK_NOTIFICATION_TAG) {
      if (closing.end !== input.length) return null;
      if (
        !fields['task-id'] ||
        (!fields.summary && !fields.event && !fields.note && !fields.result && !fields.status)
      ) {
        return null;
      }
      return { fields, hasUnknown };
    }

    const element = parseElement(input, cursor);
    if (!element || element.name === TASK_NOTIFICATION_TAG) return null;
    const key = element.name as keyof TaskFields;
    if (isTaskField(key)) {
      if (rejectsLateControlField(key, sawFreeText)) return null;
      if (Object.hasOwn(fields, key)) return null;
      fields[key] = element.content.trim();
      if (isFreeTextField(key)) sawFreeText = true;
    } else {
      hasUnknown = true;
    }
    cursor = element.end;
  }
  return null;
}

type ParsedElement = {
  name: string;
  content: string;
  end: number;
};

function parseElement(text: string, start: number): ParsedElement | null {
  const opening = parseTag(text, start);
  if (!opening || opening.kind !== 'open') return null;
  if (opening.name === TASK_NOTIFICATION_TAG) return null;
  if (isScalarTaskField(opening.name)) return parseScalarElement(text, opening);
  if (isFreeTextField(opening.name)) return parseFreeTextElement(text, opening);
  return parseStructuredElement(text, opening);
}

function parseScalarElement(
  text: string,
  opening: Extract<ParsedTag, { kind: 'open' }>
): ParsedElement | null {
  if (opening.selfClosing) return { name: opening.name, content: '', end: opening.end };

  const nextTag = text.indexOf('<', opening.end);
  if (nextTag < 0) return null;
  const closing = parseClosingTag(text, nextTag);
  if (closing?.name !== opening.name) return null;
  return { name: opening.name, content: text.slice(opening.end, nextTag), end: closing.end };
}

function parseFreeTextElement(
  text: string,
  opening: Extract<ParsedTag, { kind: 'open' }>
): ParsedElement | null {
  if (opening.selfClosing) return { name: opening.name, content: '', end: opening.end };

  let cursor = opening.end;
  let lastClose: { start: number; end: number } | undefined;

  while (cursor < text.length) {
    const nextTag = text.indexOf('<', cursor);
    if (nextTag < 0) return null;
    const boundary = parseEnvelopeTag(text, nextTag);
    if (boundary) {
      if (boundary.kind === 'close' && lastClose) {
        return {
          name: opening.name,
          content: text.slice(opening.end, lastClose.start),
          end: lastClose.end,
        };
      }
      return null;
    }

    const closing = parseClosingTag(text, nextTag);
    if (closing?.name === opening.name) {
      const following = skipWhitespace(text, closing.end);
      const followingTag = parseTag(text, following);
      if (followingTag?.kind === 'open' && followingTag.name === opening.name) return null;
      if (followingTag?.kind === 'open') {
        lastClose = {
          start: nextTag,
          end: closing.end,
        };
      }
      if (followingTag?.kind === 'close' && followingTag.name === TASK_NOTIFICATION_TAG) {
        lastClose = {
          start: nextTag,
          end: closing.end,
        };
      }
      cursor = closing.end;
      continue;
    }

    const tag = parseTag(text, nextTag);
    cursor = tag?.end ?? nextTag + 1;
  }

  if (!lastClose) return null;
  return {
    name: opening.name,
    content: text.slice(opening.end, lastClose.start),
    end: lastClose.end,
  };
}

function parseStructuredElement(
  text: string,
  opening: Extract<ParsedTag, { kind: 'open' }>
): ParsedElement | null {
  if (opening.selfClosing) return { name: opening.name, content: '', end: opening.end };

  const stack: string[] = [opening.name];
  let cursor = opening.end;
  while (cursor < text.length) {
    const nextTag = text.indexOf('<', cursor);
    if (nextTag < 0) return null;
    const tag = parseTag(text, nextTag);
    if (!tag) return null;
    if (tag.name === TASK_NOTIFICATION_TAG) return null;

    if (tag.kind === 'open') {
      if (!tag.selfClosing) {
        stack.push(tag.name);
        if (stack.length > MAX_TASK_ELEMENT_DEPTH) return null;
      }
      cursor = tag.end;
      continue;
    }

    if (stack.at(-1) !== tag.name) return null;
    stack.pop();
    if (stack.length === 0) {
      return { name: opening.name, content: text.slice(opening.end, nextTag), end: tag.end };
    }
    cursor = tag.end;
  }
  return null;
}

type ParsedTag =
  | { kind: 'open'; name: string; selfClosing: boolean; end: number }
  | { kind: 'close'; name: string; end: number };

function parseTag(text: string, start: number): ParsedTag | null {
  if (text[start] !== '<') return null;
  if (text[start + 1] === '/') return parseClosingTag(text, start);
  if (!isNameStart(text[start + 1])) return null;

  let nameEnd = start + 2;
  while (nameEnd < text.length && isNameCharacter(text[nameEnd])) nameEnd++;

  let quote: string | undefined;
  let end = nameEnd;
  for (; end < text.length; end++) {
    const character = text[end];
    if (character === '<') {
      return null;
    }
    if (quote) {
      if (character === quote) quote = undefined;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      break;
    }
  }
  if (end >= text.length || quote) return null;
  if (!validAttributes(text.slice(nameEnd, end))) return null;

  let close = end - 1;
  while (close >= nameEnd && isWhitespace(text[close])) close--;
  return {
    kind: 'open',
    name: text.slice(start + 1, nameEnd),
    selfClosing: text[close] === '/',
    end: end + 1,
  };
}

function parseEnvelopeTag(text: string, start: number): ParsedTag | null {
  const tag = parseTag(text, start);
  return tag?.name === TASK_NOTIFICATION_TAG ? tag : null;
}

function parseClosingTag(
  text: string,
  start: number
): Extract<ParsedTag, { kind: 'close' }> | null {
  if (text[start] !== '<' || text[start + 1] !== '/') return null;
  let nameEnd = start + 2;
  if (!isNameStart(text[nameEnd])) return null;
  nameEnd++;
  while (nameEnd < text.length && isNameCharacter(text[nameEnd])) nameEnd++;
  const end = skipWhitespace(text, nameEnd);
  if (text[end] !== '>') return null;
  return { kind: 'close', name: text.slice(start + 2, nameEnd), end: end + 1 };
}

function validAttributes(source: string): boolean {
  let cursor = 0;
  while (cursor < source.length) {
    cursor = skipWhitespace(source, cursor);
    if (cursor === source.length) return true;
    if (source[cursor] === '/') {
      cursor = skipWhitespace(source, cursor + 1);
      return cursor === source.length;
    }

    if (!isNameStart(source[cursor])) return false;
    cursor++;
    while (cursor < source.length && isNameCharacter(source[cursor])) cursor++;
    cursor = skipWhitespace(source, cursor);
    if (source[cursor] !== '=') return false;
    cursor++;
    cursor = skipWhitespace(source, cursor);
    const quote = source[cursor];
    if (quote !== '"' && quote !== "'") return false;
    cursor = source.indexOf(quote, cursor + 1);
    if (cursor < 0) return false;
    cursor++;
  }
  return true;
}

function skipWhitespace(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length && isWhitespace(text[cursor])) cursor++;
  return cursor;
}

function isWhitespace(character: string | undefined): boolean {
  return character !== undefined && /\s/u.test(character);
}

function isNameStart(character: string | undefined): boolean {
  return (
    character !== undefined &&
    ((character >= 'A' && character <= 'Z') ||
      (character >= 'a' && character <= 'z') ||
      character === '_' ||
      character === ':')
  );
}

function isNameCharacter(character: string | undefined): boolean {
  return (
    isNameStart(character) ||
    (character !== undefined && character >= '0' && character <= '9') ||
    character === '-' ||
    character === '.'
  );
}

function isTaskField(key: string): key is keyof TaskFields {
  return (
    key === 'task-id' ||
    key === 'tool-use-id' ||
    key === 'status' ||
    key === 'summary' ||
    key === 'event' ||
    key === 'note' ||
    key === 'result' ||
    key === 'output-file' ||
    key === 'usage'
  );
}

function isScalarTaskField(
  key: string
): key is 'task-id' | 'tool-use-id' | 'status' | 'output-file' {
  return key === 'task-id' || key === 'tool-use-id' || key === 'status' || key === 'output-file';
}

function isFreeTextField(key: string): key is 'summary' | 'event' | 'note' | 'result' {
  return key === 'summary' || key === 'event' || key === 'note' || key === 'result';
}

function isIdentityOrStateField(key: string): key is 'task-id' | 'tool-use-id' | 'status' {
  return key === 'task-id' || key === 'tool-use-id' || key === 'status';
}

function rejectsLateControlField(key: string, sawFreeText: boolean): boolean {
  return isIdentityOrStateField(key) && sawFreeText;
}

function taskUpdate(fields: TaskFields): TaskNotification | null {
  const taskId = fields['task-id'];
  const toolUseId = fields['tool-use-id'];
  const status = toNotificationStatus(fields.status);
  if (!taskId || !toolUseId || !status || fields.event !== undefined) return null;
  return {
    taskId,
    toolUseId,
    status,
    ...(fields['output-file'] ? { outputFile: fields['output-file'] } : {}),
    ...(fields.summary ? { summary: fields.summary } : {}),
  };
}

function toNotificationStatus(status: string | undefined): TaskNotification['status'] | null {
  switch (status) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'in_progress';
    case 'stopped':
    case 'killed':
    case 'cancelled':
    case 'canceled':
      return 'failed';
    default:
      return null;
  }
}
