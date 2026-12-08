import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { connectStdioAcp } from './acp-stdio';

it('retains mixed choices received on stdio in session responses and updates', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sessionUpdate = vi.fn();
  const agent = connectStdioAcp({ stdin, stdout }, () => ({
    sessionUpdate,
    requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
  }));
  const primary = { value: 'primary', name: 'Primary' };
  const group = {
    group: 'choice:primary',
    name: 'More',
    options: [{ value: 'other', name: 'Other' }],
  };
  const configOptions = [
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      currentValue: 'primary',
      options: [primary, group],
    },
  ];
  const expected = [
    {
      ...configOptions[0],
      options: [
        { group: expect.not.stringMatching(/^choice:primary$/), name: '', options: [primary] },
        group,
      ],
    },
  ];
  try {
    stdin.once('data', (data) => {
      const { id } = JSON.parse(data.toString());
      stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, result: { sessionId: 's', configOptions } })}\n`
      );
    });
    const result = await agent.newSession({ cwd: '/repo', mcpServers: [] });
    expect(result.configOptions).toMatchObject(configOptions);
    stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 's',
          update: { sessionUpdate: 'config_option_update', configOptions },
        },
      })}\n`
    );
    await vi.waitFor(() =>
      expect(sessionUpdate.mock.calls[0]?.[0].update.configOptions).toMatchObject(expected)
    );
  } finally {
    stdout.end();
    stdin.end();
  }
});
