import { describe, expect, it } from 'vitest';
import {
  mergeMcpRegistrations,
  registrationsToAcpMcpServers,
  summarizeAcpMcpServers,
} from './mcp-servers';

describe('registrationsToAcpMcpServers', () => {
  it('maps enabled stdio registrations to ACP stdio servers', () => {
    expect(
      registrationsToAcpMcpServers(
        [
          {
            name: 'filesystem',
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-filesystem'],
            env: { TOKEN: 'secret' },
          },
        ],
        { http: false, sse: false }
      )
    ).toEqual([
      {
        name: 'filesystem',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        env: [{ name: 'TOKEN', value: 'secret' }],
      },
    ]);
  });

  it('skips disabled and malformed registrations', () => {
    expect(
      registrationsToAcpMcpServers(
        [
          { name: 'disabled', command: 'node', enabled: false },
          { name: 'missing-command' },
          { name: 'missing-url', type: 'http' },
        ],
        { http: true, sse: true }
      )
    ).toEqual([]);
  });

  it('filters http and sse registrations by advertised capabilities', () => {
    const registrations = [
      {
        name: 'docs',
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer token' },
      },
      {
        name: 'events',
        type: 'sse',
        url: 'https://example.com/sse',
      },
    ];

    expect(registrationsToAcpMcpServers(registrations, { http: true, sse: false })).toEqual([
      {
        type: 'http',
        name: 'docs',
        url: 'https://example.com/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer token' }],
      },
    ]);
  });
});

describe('mergeMcpRegistrations', () => {
  it('merges configured and ephemeral servers with ephemeral entries taking precedence by name', () => {
    expect(
      mergeMcpRegistrations(
        [
          { name: 'docs', transport: 'http', url: 'https://docs.example/mcp' },
          { name: 'emdash', transport: 'http', url: 'http://127.0.0.1:1111/mcp' },
        ],
        [
          {
            name: 'emdash',
            transport: 'http',
            url: 'http://127.0.0.1:4321/mcp',
            headers: { Authorization: 'Bearer ephemeral-token' },
          },
        ]
      )
    ).toEqual([
      { name: 'docs', transport: 'http', url: 'https://docs.example/mcp' },
      {
        name: 'emdash',
        transport: 'http',
        url: 'http://127.0.0.1:4321/mcp',
        headers: { Authorization: 'Bearer ephemeral-token' },
      },
    ]);
  });
});

describe('summarizeAcpMcpServers', () => {
  it('returns the display fields for session MCP popovers', () => {
    expect(
      summarizeAcpMcpServers([
        { name: 'filesystem', command: 'npx', args: [], env: [] },
        { type: 'http', name: 'docs', url: 'https://example.com/mcp', headers: [] },
      ])
    ).toEqual([
      { name: 'filesystem', transport: 'stdio' },
      { name: 'docs', transport: 'http' },
    ]);
  });
});
