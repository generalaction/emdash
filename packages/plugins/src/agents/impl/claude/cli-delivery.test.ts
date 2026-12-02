import type { LoadSessionRequest, NewSessionRequest } from '@agentclientprotocol/sdk';
import type { AcpAgentApi } from '@emdash/core/services/agent-plugins/api/plugins';
import { describe, expect, it } from 'vitest';
import { deliverOverCliFlags, withCliFlagDelivery } from './cli-delivery';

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
});

describe('deliverOverCliFlags', () => {
  it('starts and loads sessions with the command-line delivery and leaves other calls alone', async () => {
    const calls: Array<[string, unknown]> = [];
    const agent = {
      initialize: async () => ({ protocolVersion: 1 }),
      newSession: async (params: NewSessionRequest) => {
        calls.push(['new', params]);
        return { sessionId: 's1' };
      },
      loadSession: async (params: LoadSessionRequest) => {
        calls.push(['load', params]);
        return {};
      },
      prompt: async () => ({ stopReason: 'end_turn' as const }),
      cancel: async () => {},
    } satisfies AcpAgentApi;
    const wrapped = deliverOverCliFlags(agent);

    expect(wrapped).toBe(agent);
    await wrapped.newSession({ cwd: '/repo', mcpServers: [stdio] });
    await wrapped.loadSession?.({ cwd: '/repo', sessionId: 's1', mcpServers: [stdio] });

    const options = { mcpServersDelivery: 'argv', settingsDelivery: 'argv' };
    expect(calls).toEqual([
      ['new', { cwd: '/repo', mcpServers: [stdio], _meta: { claudeCode: { options } } }],
      [
        'load',
        {
          cwd: '/repo',
          sessionId: 's1',
          mcpServers: [stdio],
          _meta: { claudeCode: { options } },
        },
      ],
    ]);
  });

  it('works for an agent without session/load', async () => {
    const agent: AcpAgentApi = {
      initialize: async () => ({ protocolVersion: 1 }),
      newSession: async () => ({ sessionId: 's1' }),
      prompt: async () => ({ stopReason: 'end_turn' }),
      cancel: async () => {},
    };
    expect(deliverOverCliFlags(agent).loadSession).toBeUndefined();
  });
});
