import { describe, expect, it, vi } from 'vitest';
import type { AgentTerminalManager } from './terminal-manager';
import { TerminalPort } from './terminal-port';

describe('TerminalPort', () => {
  it('applies the canonical terminal environment policy', async () => {
    const create = vi.fn(async () => 'terminal-1');
    const port = new TerminalPort({ create } as unknown as AgentTerminalManager);

    await port.createTerminal(
      'conversation-1',
      '/workspace',
      { PATH: '/bin', ENV_TEST: 'inherited' },
      undefined,
      { sessionId: 'session-1', command: 'node' }
    );

    expect(create).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: '/bin',
          ENV_TEST: 'inherited',
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          TERM_PROGRAM: 'emdash',
          HOME: expect.any(String),
        }),
      })
    );
  });

  it('canonicalizes ACP terminal environment names on Windows', async () => {
    const create = vi.fn(async () => 'terminal-1');
    const port = new TerminalPort({ create } as unknown as AgentTerminalManager, 'win32');

    await expect(
      port.createTerminal(
        'conversation-1',
        'C:\\workspace',
        { Path: 'C:\\agent', ENV_TEST: 'inherited' },
        undefined,
        {
          sessionId: 'session-1',
          command: 'node',
          env: [
            { name: 'Path', value: 'C:\\base' },
            { name: 'pAtH', value: 'C:\\override' },
            { name: 'anthropic_api_key', value: 'secret' },
          ],
        }
      )
    ).resolves.toEqual({ terminalId: 'terminal-1' });

    expect(create).toHaveBeenCalledWith(
      'conversation-1',
      expect.objectContaining({
        command: { kind: 'argv', command: 'node', args: [] },
        env: expect.objectContaining({
          PATH: 'C:\\override',
          ENV_TEST: 'inherited',
          ANTHROPIC_API_KEY: 'secret',
        }),
        cwd: 'C:\\workspace',
        outputByteLimit: undefined,
      })
    );

    const call = create.mock.calls[0] as unknown as Parameters<AgentTerminalManager['create']>;
    expect(Object.keys(call[1].env).filter((key) => key.toLowerCase() === 'path')).toEqual([
      'PATH',
    ]);
  });

  describe('locale', () => {
    async function terminalEnv(
      platform: NodeJS.Platform,
      agentEnv: Record<string, string>,
      explicitEnv?: Record<string, string>,
      toolEnv?: Record<string, string>
    ) {
      const create = vi.fn<AgentTerminalManager['create']>(async () => 'terminal-1');
      const port = new TerminalPort({ create } as unknown as AgentTerminalManager, platform);
      await port.createTerminal(
        'conversation-1',
        '/workspace',
        // As the plugin host builds it: explicit settings are already merged in.
        { ...agentEnv, ...explicitEnv },
        explicitEnv,
        {
          sessionId: 'session-1',
          command: 'ls',
          env: toolEnv && Object.entries(toolEnv).map(([name, value]) => ({ name, value })),
        }
      );
      return create.mock.calls[0]![1].env;
    }

    it.each<[NodeJS.Platform, Record<string, string>, string | undefined]>([
      ['linux', {}, 'C.UTF-8'],
      ['linux', { LANG: 'POSIX' }, 'C.UTF-8'],
      ['darwin', { LANG: 'C' }, 'en_US.UTF-8'],
      ['linux', { LANG: 'de_DE.UTF-8' }, 'de_DE.UTF-8'],
      ['win32', {}, undefined],
    ])('on %s with an inherited %j uses LANG=%s', async (platform, agentEnv, expected) => {
      expect((await terminalEnv(platform, agentEnv)).LANG).toBe(expected);
    });

    it.each<Record<string, string>>([{ LANG: 'C' }, { LC_ALL: 'C' }, { LC_CTYPE: 'POSIX' }])(
      'keeps %j from settings',
      async (explicit) => {
        expect(await terminalEnv('linux', { LANG: 'POSIX' }, explicit)).toMatchObject(explicit);
      }
    );

    it('lets the tool call override settings', async () => {
      const env = await terminalEnv(
        'linux',
        {},
        { LANG: 'C', ENV_TEST: 'settings' },
        { LANG: 'fr_FR.UTF-8' }
      );
      expect(env).toMatchObject({ LANG: 'fr_FR.UTF-8', ENV_TEST: 'settings' });
    });

    it('lets the tool call override settings whatever the name casing on Windows', async () => {
      const env = await terminalEnv('win32', {}, { My_Var: 'settings' }, { MY_VAR: 'tool' });
      expect(Object.entries(env).filter(([key]) => key.toLowerCase() === 'my_var')).toEqual([
        ['My_Var', 'tool'],
      ]);
    });
  });
});
