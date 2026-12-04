import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { parseSshGOutput, resolveSshConfig } from './resolve-ssh-config';

// Law: reading OpenSSH's own resolution is total and faithful. For every generated
// ssh_config block (alias, HostName, User, Port, IdentityFile paths and
// UserKnownHostsFile / GlobalKnownHostsFile lists whose absolute paths contain spaces,
// dollar-free punctuation and non-ASCII), `parseSshGOutput(ssh -F cfg -G alias)` returns
// exactly the hostname, user, port, identity files and known-hosts file lists the block
// configures. Runs only where an `ssh` binary is available.
//
// No past fix is claimed: the known_hosts list fix 801dbd4f1a lived in a connect-time
// settle step that no longer exists, and its parent passes this property. Sensitivity was
// shown by hand mutation (splitting the list at every space fails with a path containing a
// space).

// The generated config holds POSIX paths, which OpenSSH reads back unchanged on POSIX hosts.
const hasSsh = process.platform !== 'win32' && spawnSync('ssh', ['-V']).error === undefined;
const dir = mkdtempSync(join(tmpdir(), 'ssh-g-prop-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const word = fc.stringMatching(/^[A-Za-z0-9._é-]{1,6}$/);
// An absolute path whose later words never begin with `/` or `~` (the documented ambiguity).
const pathArb = fc
  .array(
    fc.array(word, { minLength: 1, maxLength: 3 }).map((w) => w.join(' ')),
    {
      minLength: 1,
      maxLength: 3,
    }
  )
  .map((segments) => `/${segments.join('/')}`);

const configArb = fc.record({
  alias: fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
  hostname: fc.stringMatching(/^[a-z][a-z0-9-]{0,8}\.example\.com$/),
  user: fc.stringMatching(/^[a-z_][a-z0-9_-]{0,8}$/),
  port: fc.integer({ min: 1, max: 65535 }),
  identityFiles: fc.uniqueArray(pathArb, { minLength: 1, maxLength: 3 }),
  userKnownHosts: fc.array(pathArb, { minLength: 1, maxLength: 3 }),
  globalKnownHosts: fc.array(pathArb, { minLength: 1, maxLength: 2 }),
});

const q = (value: string) => `"${value}"`;

// Each run starts ssh once, so the timeout follows the run count.
const TIMEOUT = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));

describe.skipIf(!hasSsh)('parseSshGOutput against ssh -G (property)', () => {
  it(
    'reads back exactly what the config block sets',
    () => {
      let n = 0;
      fc.assert(
        fc.property(configArb, (c) => {
          const file = join(dir, `config-${(n += 1)}`);
          writeFileSync(
            file,
            [
              `Host ${c.alias}`,
              `  HostName ${c.hostname}`,
              `  User ${c.user}`,
              `  Port ${c.port}`,
              ...c.identityFiles.map((p) => `  IdentityFile ${q(p)}`),
              `  UserKnownHostsFile ${c.userKnownHosts.map(q).join(' ')}`,
              `  GlobalKnownHostsFile ${c.globalKnownHosts.map(q).join(' ')}`,
              '',
            ].join('\n')
          );
          const out = spawnSync('ssh', ['-F', file, '-G', c.alias], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          expect(out.status).toBe(0);
          const resolved = parseSshGOutput(out.stdout);
          expect(resolved.hostname).toBe(c.hostname);
          expect(resolved.user).toBe(c.user);
          expect(resolved.port).toBe(c.port);
          expect(resolved.identityFile).toEqual(c.identityFiles);
          expect(resolved.userKnownHostsFile).toEqual(c.userKnownHosts);
          expect(resolved.globalKnownHostsFile).toEqual(c.globalKnownHosts);
        }),
        { interruptAfterTimeLimit: TIMEOUT * 0.8, markInterruptAsFailure: true }
      );
    },
    TIMEOUT
  );
});

// Law: the host alias reaches `ssh -G` as one plain argument. For every alias string
// (leading dashes, `-F`/`-o` lookalikes, spaces, quotes, `$`, `;`, newlines, globs,
// non-ASCII), resolveSshConfig passes the runner exactly the trimmed alias when that is one
// plain word (letters, digits and `._@%+:/[]-`, not starting with `-`) and reads its output;
// any other alias is refused before anything runs.
describe('resolveSshConfig alias argument (property)', () => {
  it('never hands ssh an option or a metacharacter as the alias', async () => {
    const aliasArb = fc
      .array(
        fc.oneof(
          fc.constantFrom(
            '-',
            '-F',
            '-oProxyCommand=x',
            ' ',
            '\t',
            '"',
            "'",
            '$',
            ';',
            '\n',
            '*',
            '|',
            'é'
          ),
          fc.stringMatching(/^[a-z0-9.@:_-]{1,6}$/)
        ),
        { minLength: 1, maxLength: 4 }
      )
      .map((parts) => parts.join(''));
    await fc.assert(
      fc.asyncProperty(aliasArb, async (alias) => {
        const seen: string[] = [];
        const runner = async (value: string) => {
          seen.push(value);
          return { stdout: 'hostname example.com\n', stderr: '' };
        };
        // A host name ssh reads as one plain word: letters, digits and `._@%+:/[]-`, not
        // starting with `-`, once surrounding whitespace is trimmed.
        const trimmed = alias.trim();
        const plain = /^[A-Za-z0-9._@%+:/[\]-]+$/.test(trimmed) && !trimmed.startsWith('-');
        const result = await resolveSshConfig(alias, { runner }).then(
          (resolved) => resolved.hostname,
          () => 'refused'
        );
        if (plain) {
          expect(result).toBe('example.com');
          expect(seen).toEqual([trimmed]);
        } else {
          expect(result).toBe('refused');
          expect(seen).toEqual([]);
        }
      })
    );
  });
});
