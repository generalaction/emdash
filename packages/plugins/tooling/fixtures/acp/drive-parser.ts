import { readFileSync } from 'node:fs';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { EnrichHook, TranscriptTurn } from '@emdash/core/runtimes/acp/api';
import {
  AcpTranscriptParser,
  decodeSessionUpdate,
  SubagentTranscripts,
} from '@emdash/core/runtimes/acp/api';

export interface RecordedPrompt {
  kind: 'prompt';
  sessionId: string;
  content: Array<{ type: string; text?: string }>;
}

export interface RecordedSessionUpdate {
  kind: 'session_update';
  sessionId: string;
  update: unknown;
}

export interface RecordedPromptResult {
  kind: 'prompt_result';
  sessionId: string;
  stopReason: string | null | undefined;
}

export interface RecordedConfigOptionSet {
  kind: 'config_option_set';
  sessionId: string;
  responseConfigOptions: unknown;
}

export interface RecordedModeSet {
  kind: 'mode_set';
  sessionId: string;
  modeId: string;
}

export type RecordedEvent =
  | RecordedPrompt
  | RecordedSessionUpdate
  | RecordedPromptResult
  | RecordedConfigOptionSet
  | RecordedModeSet;

export interface RecordedEntry {
  seq: number;
  ts: number;
  event: RecordedEvent | { kind: string };
}

export interface FixtureFile {
  meta: {
    sessionId: string;
    providerId: string;
    initialConfigOptions?: unknown;
  };
  events: RecordedEntry[];
}

export interface DriveParserOptions {
  enrich?: EnrichHook;
}

export function loadFixture(url: URL): FixtureFile {
  return JSON.parse(readFileSync(url, 'utf8')) as FixtureFile;
}

export function driveParser(
  fixture: FixtureFile,
  options: DriveParserOptions = {}
): AcpTranscriptParser {
  const { meta, events } = fixture;
  const parser = new AcpTranscriptParser({
    conversationId: meta.sessionId,
    ...(options.enrich ? { enrich: options.enrich } : {}),
  });

  if (Array.isArray(meta.initialConfigOptions)) {
    parser.push({
      sessionUpdate: 'config_option_update',
      sessionId: meta.sessionId,
      configOptions: meta.initialConfigOptions,
    } as unknown as SessionUpdate);
  }

  for (const entry of events) {
    const kind = (entry.event as { kind: string }).kind;

    switch (kind) {
      case 'prompt': {
        const ev = entry.event as RecordedPrompt;
        for (const block of ev.content) {
          if (block.type === 'text' && block.text) {
            parser.push({
              sessionUpdate: 'user_message_chunk',
              sessionId: ev.sessionId,
              messageId: undefined,
              content: { type: 'text', text: block.text },
            } as unknown as SessionUpdate);
          }
        }
        break;
      }
      case 'session_update': {
        const ev = entry.event as RecordedSessionUpdate;
        if (ev.sessionId !== meta.sessionId) break;
        parser.push(ev.update as SessionUpdate);
        break;
      }
      case 'prompt_result':
        parser.endTurn();
        break;
      case 'config_option_set': {
        const ev = entry.event as RecordedConfigOptionSet;
        if (Array.isArray(ev.responseConfigOptions)) {
          parser.push({
            sessionUpdate: 'config_option_update',
            sessionId: ev.sessionId,
            configOptions: ev.responseConfigOptions,
          } as unknown as SessionUpdate);
        }
        break;
      }
      case 'mode_set': {
        const ev = entry.event as RecordedModeSet;
        parser.push({
          sessionUpdate: 'current_mode_update',
          sessionId: ev.sessionId,
          currentModeId: ev.modeId,
        } as unknown as SessionUpdate);
        break;
      }
      default:
        break;
    }
  }

  return parser;
}

export interface DrivenSubagent {
  sessionId: string;
  committed: readonly TranscriptTurn[];
  active: TranscriptTurn | null;
}

/**
 * Folds the subagents' own sessions of a fixture the way the runtime does: every session
 * announced by `subagent_update` (on the root or on another child) gets its own transcript,
 * and a child the parent reports `idle` ends its run.
 */
export function driveSubagents(
  fixture: FixtureFile,
  options: DriveParserOptions = {}
): DrivenSubagent[] {
  const { meta, events } = fixture;
  const subagents = new SubagentTranscripts(meta.sessionId, () => {});
  const children = new Set<string>();
  const decode = (update: SessionUpdate) => {
    const event = decodeSessionUpdate(update);
    return options.enrich ? options.enrich(event, update, { scope: meta.sessionId }) : event;
  };
  let at = 0;
  for (const entry of events) {
    if (entry.event.kind !== 'session_update') continue;
    const ev = entry.event as RecordedSessionUpdate;
    const update = ev.update as SessionUpdate;
    const event = decode(update);
    at += 1;
    if (event.kind === 'subagent_session') children.add(event.sessionId);
    if (ev.sessionId === meta.sessionId) {
      if (event.kind === 'subagent_session') subagents.settle(event, at);
    } else if (children.has(ev.sessionId)) {
      subagents.push(ev.sessionId, event, at);
    }
  }
  return [...children].map((sessionId) => {
    const parser = subagents.get(sessionId);
    return {
      sessionId,
      committed: parser?.history ?? [],
      active: parser?.activeTurn ?? null,
    };
  });
}
