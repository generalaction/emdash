import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { transcriptTurnSchema } from '#runtimes/acp/api/models/turns';
import { toolNodeSchema } from '#runtimes/acp/api/models/turns/tool-calls';
import { AcpTranscriptParser } from '../reducer/parser';
import { agentStateSchema } from './agents';
import { sessionConfigStateSchema, sessionUsageSchema } from './config';
import { planStateSchema } from './plan';

function buildParserOutput(): AcpTranscriptParser {
  const parser = new AcpTranscriptParser({ conversationId: 'models-test' });
  parser.push({
    sessionUpdate: 'user_message_chunk',
    sessionId: 'session-1',
    messageId: 'user-1',
    content: { type: 'text', text: 'Audit the reducer.' },
  } as unknown as SessionUpdate);
  parser.push({
    sessionUpdate: 'config_option_update',
    sessionId: 'session-1',
    configOptions: [
      {
        id: 'model',
        name: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'sonnet',
        options: [{ value: 'sonnet', name: 'Sonnet' }],
      },
      {
        id: 'collaboration_mode',
        name: 'collaboration_mode',
        category: 'collaboration_mode',
        type: 'select',
        currentValue: 'plan',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan', description: 'Plan before making changes' },
        ],
      },
    ],
  } as unknown as SessionUpdate);
  parser.push({
    sessionUpdate: 'usage_update',
    sessionId: 'session-1',
    used: 100,
    size: 200000,
    cost: { amount: 0.01, currency: 'USD' },
  } as unknown as SessionUpdate);
  parser.push({
    sessionUpdate: 'tool_call',
    sessionId: 'session-1',
    toolCallId: 'execute-1',
    title: 'echo ok',
    kind: 'execute',
    status: 'in_progress',
    terminalId: 'term-1',
    content: [],
  } as unknown as SessionUpdate);
  parser.push({
    sessionUpdate: 'tool_call_update',
    sessionId: 'session-1',
    toolCallId: 'execute-1',
    title: null,
    kind: 'execute',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
  } as unknown as SessionUpdate);
  parser.push({
    sessionUpdate: 'plan',
    sessionId: 'session-1',
    entries: [{ content: 'Read reducer.ts', status: 'pending', priority: 'medium' }],
  } as unknown as SessionUpdate);
  parser.pushEvent(
    {
      kind: 'subagent',
      toolCallId: 'tool-1',
      title: 'Inspect reducer',
      status: 'in_progress',
      parentToolCallId: null,
      background: true,
      agentId: 'agent-1',
      outputFile: '/tmp/agent-1.output',
    },
    100
  );
  parser.endTurn(200);
  return parser;
}

describe('ACP zod models', () => {
  it('parses every tool call kind as a tool node child', () => {
    const base = {
      id: 'tool-1',
      seq: 0,
      toolCallId: 'call-1',
      title: 'Tool',
      status: 'running' as const,
    };
    const tools = [
      { ...base, kind: 'execute-tool-call' as const },
      { ...base, kind: 'read-tool-call' as const },
      { ...base, kind: 'create-file-tool-call' as const, path: 'file', content: '' },
      { ...base, kind: 'modify-file-tool-call' as const, path: 'file', oldText: '', newText: '' },
      { ...base, kind: 'delete-file-tool-call' as const, path: 'file' },
      { ...base, kind: 'search-tool-call' as const, query: 'query' },
      { ...base, kind: 'mcp-tool-call' as const, tool: 'tool' },
      { ...base, kind: 'web-fetch-tool-call' as const, url: 'https://example.com' },
      { ...base, kind: 'spawn-subagent-tool-call' as const, name: 'agent' },
      { ...base, kind: 'create-plan-tool-call' as const, planId: 'plan-1' },
      { ...base, kind: 'unknown-tool-call' as const, toolKind: null, name: 'tool' },
    ];

    for (const tool of tools) {
      expect(toolNodeSchema.parse(tool)).toMatchObject({ kind: tool.kind });
    }
  });

  it('validates representative parser output', () => {
    const parser = buildParserOutput();

    expect(() => transcriptTurnSchema.array().parse(parser.history)).not.toThrow();
    expect(() => sessionConfigStateSchema.parse(parser.config)).not.toThrow();
    expect(
      parser.config.options?.find((option) => option.category === 'collaboration_mode')
    ).toMatchObject({
      id: 'collaboration_mode',
      currentValue: 'plan',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan', description: 'Plan before making changes' },
      ],
    });
    expect(() =>
      parser.usage === null ? null : sessionUsageSchema.parse(parser.usage)
    ).not.toThrow();
    expect(() => agentStateSchema.array().parse(parser.agents)).not.toThrow();
    expect(() => (parser.plan === null ? null : planStateSchema.parse(parser.plan))).not.toThrow();
  });
});
