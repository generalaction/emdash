import { ok } from '@emdash/shared';
import { createScope } from '@emdash/shared/concurrency';
import { noopLogger } from '@emdash/shared/logger';
import { GROWTH_TEST_TIMEOUT_MS, LINEAR_GROWTH_LIMIT, measureGrowth } from '@emdash/shared/testing';
import { peek } from '@emdash/wire/state';
import { describe, expect, it } from 'vitest';
import { createAgentConfigAgentsModel } from '#runtimes/agent-config/node/state/live-models';
import type { AgentPluginHost } from '#services/agent-plugins/api/plugins';
import { FakePtySpawner } from '#services/pty/testing';
import { AgentAuthManager, extractAuthUrl, stripTrailingUrlPunctuation } from './auth';
import { AgentInstallManager } from './install';

describe('stripTrailingUrlPunctuation', () => {
  it.each([
    ['https://a.com/x', 'https://a.com/x'],
    ['https://a.com/x).', 'https://a.com/x'],
    ['https://a.com/x];,', 'https://a.com/x'],
    // Balanced brackets are not considered: the closing parenthesis is dropped too.
    ['https://a.com/(x)', 'https://a.com/(x'],
    ['https://a.com/x!', 'https://a.com/x!'],
  ])('strips %j', (input, expected) => {
    expect(stripTrailingUrlPunctuation(input)).toBe(expected);
  });

  // Growth tests time the same input shape at N and 8N: linear work grows about 8x and
  // quadratic work about 64x, regardless of how fast the machine is.
  it(
    'strips a long punctuation run in linear time',
    () => {
      const url = (size: number) => `https://a/${')'.repeat(size)}x${').;,]'.repeat(size / 5)}`;
      expect(stripTrailingUrlPunctuation(url(1_000))).toBe(`https://a/${')'.repeat(1_000)}x`);
      const growth = measureGrowth((size) => stripTrailingUrlPunctuation(url(size)), {
        size: 1_000,
      });
      expect(growth.ratio, JSON.stringify(growth)).toBeLessThan(LINEAR_GROWTH_LIMIT);
    },
    GROWTH_TEST_TIMEOUT_MS
  );
});

describe('extractAuthUrl', () => {
  const codex = 'https://auth.openai.com/codex/device';
  const claude = 'https://claude.ai/oauth/authorize?code=true&state=xyz';
  const cursor = 'https://cursor.com/loginDeepControl?challenge=abc&uuid=def';
  const origin = 'https://auth.example.com';
  const login = `${origin}/login`;
  const unicode = `${login}/café/東京?state=%C2%9C`;

  it.each([
    [
      'Open \x1b[4mhttps://auth.example.com/oauth?state=xyz\x1b[0m to sign in\r\n',
      'https://auth.example.com/oauth?state=xyz',
    ],
    [
      '\x1b]8;;https://auth.example.com/login\x07Click here\x1b]8;;\x07',
      'https://auth.example.com/login',
    ],
    ['\x1b[36mhttps://auth.example.com\x1b[0m', 'https://auth.example.com'],
    ['Visit (https://auth.example.com/verify).', 'https://auth.example.com/verify'],
    ['no url here', null],
    [`   \x1b[94m${codex}\x1b[0m\n`, codex],
    [`\x1b]8;;${claude}\x1b\\${claude.replace('&state', '\r\n&state')}\x1b]8;;\x1b\\`, claude],
    [`\x1b[2m${cursor}\x1b[22m\r\n`, cursor],
    [`\x1b]8;;${login}\x07${login}\x1b]8;;\x07`, login],
    [`${login}\x1b[38:5:33m?state=xyz\x1b[m`, `${login}?state=xyz`],
    [`https://auth\x1b[1;36m.example.com\x9b0m/login`, login],
    [`\x1b[36m${origin}\x1b[0m\x1b(B/login`, login],
    [`${login}\r\nNext`, login],
    [`${login}\x9cNext`, login],
    [`${login}\x1b[2KNext`, login],
    [unicode, unicode],
  ])('extracts clean URL from %j', (chunk, expected) => {
    expect(extractAuthUrl(chunk)).toBe(expected);
  });
});

it('publishes the cleaned pending URL once across styled text and an OSC 8 repaint', async ({
  onTestFinished,
}) => {
  const scope = createScope({ label: 'login-url', logger: noopLogger });
  onTestFinished(() => scope.dispose());
  const provider = { metadata: { id: 'claude', name: 'Claude Code' } };
  const agentHost = {
    homeDir: '/home/test',
    get: () => provider,
    getAll: () => [provider],
    buildLoginCommand: async () => ok({ command: 'claude', args: ['auth', 'login'], env: {} }),
  } as unknown as AgentPluginHost;
  const ptySpawner = new FakePtySpawner({ exitOnKill: false });
  const deps = { scope, logger: noopLogger, agentHost, ptySpawner };
  const model = createAgentConfigAgentsModel();
  const auth = new AgentAuthManager(deps, new AgentInstallManager(deps, model));
  expect(await auth.startLogin('claude', 'login')).toEqual(ok(undefined));
  const pty = ptySpawner.processes[0]!;
  const pending = () => peek(model.states.list).claude?.auth.login?.pendingUrl;

  const url = 'https://claude.ai/oauth/authorize?state=xyz';
  pty.emitData('https://claude.ai/oauth/authorize\x1b[33m?state=xyz\x1b[0m\r\n');
  const first = pending();
  expect(first?.url).toBe(url);
  expect(auth.markUrlHandled('claude', first!.id)).toEqual(ok(undefined));
  pty.emitData(`\x1b]8;;${url}\x1b\\${url}\x1b]8;;\x1b\\`);
  expect(pending()).toBeNull();
});
