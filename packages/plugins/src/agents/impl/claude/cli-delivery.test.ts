import { PassThrough } from 'node:stream';
import type { LoadSessionRequest, NewSessionRequest } from '@agentclientprotocol/sdk';
import type { AcpAgentApi } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it, vi } from 'vitest';
import { deliverOverCliFlags, withCliFlagDelivery } from './cli-delivery';
import { provider } from './index';

const stdio = { name: 'fixed', command: 'node', args: ['server.mjs'], env: [] };

describe('withCliFlagDelivery', () => {
  it('asks for MCP servers and settings on the command line', () => {
    const request: NewSessionRequest = { cwd: '/repo', mcpServers: [stdio] };
    expect(withCliFlagDelivery(request)).toEqual({
      cwd: '/repo',
      mcpServers: [stdio],
      _meta: {
        claudeCode: { options: { mcpServersDelivery: 'argv', settingsDelivery: 'argv' } },
      },
    });
  });

  it('keeps the meta and options a request already carries, and lets its own delivery win', () => {
    const request: LoadSessionRequest = {
      cwd: '/repo',
      sessionId: 's1',
      mcpServers: [],
      _meta: {
        other: 1,
        claudeCode: {
          emitRawSDKMessages: true,
          options: { model: 'opus', mcpServersDelivery: 'initialize' },
        },
      },
    };
    expect(withCliFlagDelivery(request)._meta).toEqual({
      other: 1,
      claudeCode: {
        emitRawSDKMessages: true,
        options: { model: 'opus', mcpServersDelivery: 'initialize', settingsDelivery: 'argv' },
      },
    });
  });

  it('keeps the command-line delivery when a request names an option as undefined', () => {
    const request: NewSessionRequest = {
      cwd: '/repo',
      mcpServers: [],
      _meta: {
        claudeCode: { options: { mcpServersDelivery: undefined, settingsDelivery: undefined } },
      },
    };
    expect(withCliFlagDelivery(request)._meta).toEqual({
      claudeCode: { options: { mcpServersDelivery: 'argv', settingsDelivery: 'argv' } },
    });
  });
});

const options = { mcpServersDelivery: 'argv', settingsDelivery: 'argv' };

function fakeAgent() {
  const calls: Array<[string, unknown]> = [];
  const agent = {
    initialize: vi.fn(async (params: unknown) => {
      calls.push(['initialize', params]);
      return { protocolVersion: 1 };
    }),
    newSession: vi.fn(async (params: NewSessionRequest) => {
      calls.push(['new', params]);
      return { sessionId: 's1' };
    }),
    loadSession: vi.fn(async (params: LoadSessionRequest) => {
      calls.push(['load', params]);
      return {};
    }),
    prompt: vi.fn(async (params: unknown) => {
      calls.push(['prompt', params]);
      return { stopReason: 'end_turn' as const };
    }),
    cancel: vi.fn(async (params: unknown) => {
      calls.push(['cancel', params]);
    }),
  } satisfies AcpAgentApi;
  return { agent, calls };
}

describe('deliverOverCliFlags', () => {
  it('starts and loads sessions with the command-line delivery and leaves other calls alone', async () => {
    const { agent, calls } = fakeAgent();
    const wrapped = deliverOverCliFlags(agent);
    expect(wrapped).toBe(agent);

    const init = { protocolVersion: 1, clientCapabilities: {} };
    const prompt = { sessionId: 's1', prompt: [{ type: 'text' as const, text: 'hi' }] };
    const cancel = { sessionId: 's1' };
    expect(await wrapped.initialize(init)).toEqual({ protocolVersion: 1 });
    await wrapped.newSession({ cwd: '/repo', mcpServers: [stdio] });
    await wrapped.loadSession?.({ cwd: '/repo', sessionId: 's1', mcpServers: [stdio] });
    expect(await wrapped.prompt(prompt)).toEqual({ stopReason: 'end_turn' });
    await wrapped.cancel(cancel);

    expect(calls).toEqual([
      ['initialize', init],
      ['new', { cwd: '/repo', mcpServers: [stdio], _meta: { claudeCode: { options } } }],
      [
        'load',
        { cwd: '/repo', sessionId: 's1', mcpServers: [stdio], _meta: { claudeCode: { options } } },
      ],
      ['prompt', prompt],
      ['cancel', cancel],
    ]);
    // The very same arguments, not copies with added options.
    expect(calls[0]?.[1]).toBe(init);
    expect(calls[3]?.[1]).toBe(prompt);
    expect(calls[4]?.[1]).toBe(cancel);
  });

  it('starts sessions with the command-line delivery for an agent without session/load', async () => {
    const { agent, calls } = fakeAgent();
    const { loadSession: _omitted, ...withoutLoad } = agent;
    const wrapped = deliverOverCliFlags(withoutLoad);
    expect(wrapped.loadSession).toBeUndefined();
    await wrapped.newSession({ cwd: '/repo', mcpServers: [] });
    expect(calls).toEqual([
      ['new', { cwd: '/repo', mcpServers: [], _meta: { claudeCode: { options } } }],
    ]);
  });
});

describe('Claude ACP connection', () => {
  it('sends session/new and session/load with the command-line delivery', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const outbound: Array<{ id: number; method: string; params: { _meta?: unknown } }> = [];
    let buffered = '';
    stdin.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const message = JSON.parse(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        outbound.push(message);
        const result = message.method === 'session/new' ? { sessionId: 's1' } : {};
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
        newline = buffered.indexOf('\n');
      }
    });
    const agent = provider.behavior.acp!.connect({ stdin, stdout }, () => ({}) as never);

    await agent.newSession({ cwd: '/repo', mcpServers: [stdio] });
    await agent.loadSession?.({ cwd: '/repo', sessionId: 's1', mcpServers: [stdio] });

    expect(outbound.map((message) => [message.method, message.params._meta])).toEqual([
      ['session/new', { claudeCode: { options } }],
      ['session/load', { claudeCode: { options } }],
    ]);
    stdin.destroy();
    stdout.destroy();
  });
});
