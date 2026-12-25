import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  resolveAgentSocketFromResolved,
  resolveSshConfig,
  type ResolvedAgentSocket,
  type ResolvedSshConfig,
} from './resolve-ssh-config';

// Law (round trip): the IdentityAgent setting is generated first, as what it means (disable the
// agent, read an environment variable that is set or not, use a literal socket path, or no setting
// at all), then written into `ssh -G` output in one of its accepted spellings among unrelated
// lines; the resolved agent socket is exactly what was generated. IdentityFile lines come back as
// written, in order.
// Law (last one wins): with any IdentityAgent lines before the final one, the resolved agent
// socket is still exactly what the final line was generated to mean.
//
// Guards:
// - b61dfbbab4 (#1157), config-read half: the IdentityAgent configured for a host is read and
//   becomes the agent socket; the connect call site preferring it over SSH_AUTH_SOCK
//   (ssh-connect-auth.ts) is not tested here.
// - 40fae5568f (#1274): `IdentityAgent none` was treated as a socket path instead of disabling
//   the agent.
// - c35d8bd348 (#1274), SSH_AUTH_SOCK half: the literal `IdentityAgent SSH_AUTH_SOCK` means the
//   SSH_AUTH_SOCK environment variable; its `Host *` fallback half is done by `ssh -G` today and
//   is not tested.
//
// Run count and seed come from tooling/vitest/setup-fast-check.mjs.

type Environment = Record<string, string | undefined>;

// What an IdentityAgent line means: the value it is written as, the environment it needs, and
// the agent socket that meaning gives.
type AgentSetting = { text: string; env: Environment; expected: ResolvedAgentSocket };

const disabled: fc.Arbitrary<AgentSetting> = fc
  .constantFrom('none', 'NONE', 'None', 'nOnE')
  .map((text) => ({ text, env: {}, expected: { kind: 'disabled' } }));

const variableName = fc.oneof(
  fc.constantFrom('SSH_AUTH_SOCK', 'MY_AGENT', 'AGENT_1'),
  fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,10}$/)
);
const socketPath = fc.oneof(
  fc.constantFrom(
    '~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
    '/tmp/agent sock',
    '/run/user/1000/gnupg/S.gpg-agent.ssh',
    'nonesuch',
    'none.sock',
    '/none'
  ),
  fc.stringMatching(/^[a-z0-9._-]{1,10}$/).map((name) => `/tmp/${name}.sock`)
);

const fromVariable: fc.Arbitrary<AgentSetting> = fc
  .record({
    name: variableName,
    form: fc.constantFrom('$name', '${name}', 'bare'),
    value: fc.option(socketPath, { nil: undefined }),
  })
  .map(({ name, form, value }) => {
    // The bare spelling exists only for SSH_AUTH_SOCK.
    const variable = form === 'bare' ? 'SSH_AUTH_SOCK' : name;
    const text = form === 'bare' ? variable : form === '$name' ? `$${variable}` : `\${${variable}}`;
    return {
      text,
      env: { [variable]: value },
      expected: value === undefined ? { kind: 'unset' } : { kind: 'socket', path: value },
    };
  });

const literalPath: fc.Arbitrary<AgentSetting> = socketPath.map((path) => ({
  text: path,
  env: {},
  expected: { kind: 'socket', path },
}));

const agentSetting = fc.oneof(disabled, fromVariable, literalPath);

const separator = fc.constantFrom(' ', '\t', '  ', ' \t');
const agentLine = (value: string) =>
  fc
    .tuple(fc.constantFrom('identityagent', 'IdentityAgent', 'IDENTITYAGENT'), separator)
    .map(([key, sep]) => `${key}${sep}${value}`);

const identityFile = fc.constantFrom(
  '~/.ssh/id_ed25519',
  '/keys/a b',
  'C:\\Users\\me\\.ssh\\id_rsa'
);
// Unrelated settings, at most one line per key (as `ssh -G` prints them), each with the
// fields it means for the parsed config, written by hand from OpenSSH's meaning of the key.
const OTHER: Array<{ line: string; key: string; fields: Partial<ResolvedSshConfig> }> = [
  { line: 'hostname example.internal', key: 'hostname', fields: { hostname: 'example.internal' } },
  { line: 'user me', key: 'user', fields: { user: 'me' } },
  { line: 'port 2222', key: 'port', fields: { port: 2222 } },
  { line: 'forwardagent yes', key: 'forwardagent', fields: { forwardAgent: true } },
  { line: 'forwardagent no', key: 'forwardagent', fields: { forwardAgent: false } },
  { line: 'identitiesonly yes', key: 'identitiesonly', fields: { identitiesOnly: true } },
  { line: 'identitiesonly no', key: 'identitiesonly', fields: { identitiesOnly: false } },
  { line: 'sendenv SSH_AUTH_SOCK', key: 'sendenv', fields: {} },
];
const DEFAULTS: ResolvedSshConfig = {
  hostname: '',
  user: '',
  port: 22,
  identityFile: [],
  identityAgentDisabled: false,
  identitiesOnly: false,
  forwardAgent: false,
};
const otherLines = fc
  .uniqueArray(fc.constantFrom(...OTHER.keys()), {
    maxLength: 4,
    selector: (index) => OTHER[index]!.key,
  })
  .map((indexes) => indexes.map((index) => OTHER[index]!));

// Environment variables unrelated to the setting, including a set SSH_AUTH_SOCK, so a setting that
// does not name a variable must not pick one up.
const ambientEnvironment = fc.record(
  {
    SSH_AUTH_SOCK: fc.constantFrom('/tmp/launchd/Listeners', '/run/user/1000/ssh-agent'),
    HOME: fc.constant('/home/me'),
  },
  { requiredKeys: [] }
);

// Writes the agent lines in order, with unrelated lines, IdentityFile lines and blank lines
// between and after them.
function render(
  agentLines: string[],
  fill: { other: Array<{ line: string }>; files: string[]; newline: string; blank: boolean }
): { text: string; files: string[] } {
  const filler = [
    ...fill.other.map((other) => other.line),
    ...fill.files.map((file) => `identityfile ${file}`),
  ];
  const lines = agentLines.flatMap((line, index) => [...filler.slice(index, index + 1), line]);
  lines.push(...filler.slice(agentLines.length));
  // Filler keeps its order, so the IdentityFile lines appear in the order generated.
  return {
    text: lines.join(fill.blank ? fill.newline.repeat(2) : fill.newline),
    files: fill.files,
  };
}

const filling = fc.record({
  other: otherLines,
  files: fc.array(identityFile, { maxLength: 3 }),
  newline: fc.constantFrom('\n', '\r\n'),
  blank: fc.boolean(),
});

async function resolveFrom(text: string, env: Environment): Promise<ResolvedAgentSocket> {
  const runner = async () => ({ stdout: text, stderr: '' });
  return resolveAgentSocketFromResolved(await resolveSshConfig('host', { runner }), env);
}

const writtenSetting = agentSetting.chain((setting) =>
  agentLine(setting.text).map((line) => ({ ...setting, line }))
);
const unsetAgent: ResolvedAgentSocket = { kind: 'unset' };

describe('ssh -G agent resolution properties', () => {
  it('resolves the IdentityAgent setting it was written from, or unset without one', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.option(writtenSetting, { nil: null }),
        filling,
        ambientEnvironment,
        async (setting, fill, ambient) => {
          const { text, files } = render(setting ? [setting.line] : [], fill);
          const env = { ...ambient, ...setting?.env };

          await expect(resolveFrom(text, env)).resolves.toEqual(setting?.expected ?? unsetAgent);
          const resolved = await resolveSshConfig('host', {
            runner: async () => ({ stdout: text, stderr: '' }),
          });
          // Every attribute of the parsed config, from what each generated line means.
          const agentFields: Partial<ResolvedSshConfig> = !setting
            ? {}
            : setting.expected.kind === 'disabled'
              ? { identityAgentDisabled: true }
              : { identityAgent: setting.text };
          expect(resolved).toEqual({
            ...DEFAULTS,
            ...Object.assign({}, ...fill.other.map((other) => other.fields)),
            identityFile: files,
            ...agentFields,
          });
        }
      )
    );
  });

  it('lets the last IdentityAgent line win over any earlier ones', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(writtenSetting, { minLength: 1, maxLength: 3 }),
        writtenSetting,
        filling,
        ambientEnvironment,
        async (earlier, last, fill, ambient) => {
          // Every setting's variables are set, the last one's taking precedence.
          const env = Object.assign({ ...ambient }, ...earlier.map((item) => item.env), last.env);
          const after = render([...earlier.map((item) => item.line), last.line], fill).text;

          await expect(resolveFrom(after, env)).resolves.toEqual(last.expected);
        }
      )
    );
  });
});
