import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHostKeyVerifier,
  fileKnownHostsStore,
  loadKnownHosts,
  type HostKeyRejection,
  type KnownHostsStore,
} from './known-hosts';

// Differential test: for each query, the verifier's verdict must equal what OpenSSH's own
// matcher (`ssh-keygen -F <name> -f <file>`) finds, combined with a plain key comparison.
// The verdict rule on top of the matches is the product decision: a revoked match refuses,
// an identical key is known, another key of the same type is a change, keys of other types
// only are a type mismatch (refused, never recorded), and no match at all is first-seen.

const hasSshKeygen = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' }).error === undefined;

type Verdict = 'known' | 'unknown' | HostKeyRejection['kind'];
type KeyName = 'A' | 'B' | 'C' | 'D';

interface PublicKey {
  type: string;
  base64: string;
}

function generate(dir: string, name: string, args: string[]): PublicKey {
  const file = join(dir, name);
  const result = spawnSync('ssh-keygen', ['-q', '-N', '', '-C', '', '-f', file, ...args]);
  if (result.status !== 0) throw new Error(`ssh-keygen failed: ${String(result.stderr)}`);
  const [type, base64] = readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/u);
  return { type: type!, base64: base64! };
}

/** OpenSSH's lookup name for an ASCII host: lowercased, `[host]:port` off port 22. */
function openSshName(host: string, port: number): string {
  const name = host.toLowerCase();
  return port === 22 ? name : `[${name}]:${port}`;
}

/** Lines `ssh-keygen -F` prints as matching `name` in `file`: marker, type, key. */
function sshKeygenMatches(name: string, file: string): Array<{ marker?: string } & PublicKey> {
  const result = spawnSync('ssh-keygen', ['-F', name, '-f', file], { encoding: 'utf8' });
  if (result.status === 1) return [];
  if (result.status !== 0) throw new Error(`ssh-keygen -F ${name} failed: ${result.stderr}`);
  return result.stdout
    .split('\n')
    .filter((text) => text.trim() && !text.startsWith('#'))
    .map((text) => {
      const fields = text.trim().split(/\s+/u);
      const marker = fields[0]!.startsWith('@') ? fields.shift()!.slice(1) : undefined;
      return { ...(marker ? { marker } : {}), type: fields[1]!, base64: fields[2]! };
    });
}

function expectedVerdict(matches: Array<{ marker?: string } & PublicKey>, key: PublicKey): Verdict {
  const same = (line: PublicKey) => line.base64 === key.base64;
  if (matches.some((line) => line.marker === 'revoked' && same(line))) return 'revoked';
  const plain = matches.filter((line) => line.marker === undefined);
  if (plain.some(same)) return 'known';
  if (plain.some((line) => line.type === key.type)) return 'changed';
  if (plain.length > 0) return 'mismatched-type';
  return 'unknown';
}

// Each case spawns ssh-keygen; how long that takes is up to the machine, so no time limit.
describe.skipIf(!hasSshKeygen)('known_hosts verdicts match ssh-keygen -F', { timeout: 0 }, () => {
  let dir: string;
  let keys: Record<KeyName, PublicKey>;
  let files: string[];

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'emdash-known-hosts-diff-'));
    keys = {
      A: generate(dir, 'a', ['-t', 'ed25519']),
      B: generate(dir, 'b', ['-t', 'ed25519']),
      C: generate(dir, 'c', ['-t', 'ecdsa', '-b', '256']),
      D: generate(dir, 'd', ['-t', 'rsa', '-b', '2048']),
    };
    const k = (name: KeyName) => `${keys[name].type} ${keys[name].base64}`;

    const plain = join(dir, 'known_hosts');
    writeFileSync(
      plain,
      [
        '# a comment line, then a blank one',
        '',
        `plain.example.com ${k('A')}`,
        `[ported.example.com]:2222 ${k('B')}`,
        `*.wild.example.com,!deny.wild.example.com ${k('A')}`,
        `q?.example.com ${k('C')}`,
        `multi.example.com ${k('A')}`,
        `multi.example.com ${k('C')}`,
        `@revoked revoked.example.com ${k('B')}`,
        `revoked.example.com ${k('B')}`,
        `@cert-authority *.ca.example.com ${k('A')}`,
        `[b22.example.com]:22 ${k('A')}`,
        `10.0.0.5,ip.example.com ${k('D')} trailing comment`,
        `split.example.com ${k('A')}`,
        '',
      ].join('\n')
    );

    // CRLF line endings and no final newline.
    const crlf = join(dir, 'known_hosts2');
    writeFileSync(
      crlf,
      [
        `crlf.example.com ${k('A')}`,
        `crlf.example.com ${k('D')}`,
        `nonl.example.com ${k('C')}`,
      ].join('\r\n')
    );

    // Hashed by OpenSSH itself (`HashKnownHosts yes` writes the same form).
    const hashed = join(dir, 'hashed_hosts');
    writeFileSync(
      hashed,
      [
        `hashed.example.com ${k('A')}`,
        `[hport.example.com]:2200 ${k('C')}`,
        `split.example.com ${k('D')}`,
        '',
      ].join('\n')
    );
    const hashing = spawnSync('ssh-keygen', ['-H', '-f', hashed], { encoding: 'utf8' });
    if (hashing.status !== 0) throw new Error(`ssh-keygen -H failed: ${hashing.stderr}`);
    if (!readFileSync(hashed, 'utf8').startsWith('|1|')) throw new Error('hosts not hashed');

    files = [plain, crlf, hashed];
  }, 0);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const queries: Array<[host: string, port: number]> = [
    ['plain.example.com', 22],
    ['PLAIN.Example.com', 22],
    ['plain.example.com', 2222],
    ['ported.example.com', 2222],
    ['ported.example.com', 22],
    ['a.wild.example.com', 22],
    ['A.Wild.Example.com', 22],
    ['deny.wild.example.com', 22],
    ['wild.example.com', 22],
    ['qa.example.com', 22],
    ['qab.example.com', 22],
    ['multi.example.com', 22],
    ['revoked.example.com', 22],
    ['x.ca.example.com', 22],
    ['b22.example.com', 22],
    ['10.0.0.5', 22],
    ['ip.example.com', 22],
    ['crlf.example.com', 22],
    ['nonl.example.com', 22],
    ['hashed.example.com', 22],
    ['Hashed.Example.COM', 22],
    ['hashed.example.com', 2200],
    ['hport.example.com', 2200],
    ['hport.example.com', 22],
    ['split.example.com', 22],
    ['unknown.example.com', 22],
  ];
  const keyNames: KeyName[] = ['A', 'B', 'C', 'D'];

  it.each(queries)('%s port %i', async (host, port) => {
    const appended: string[] = [];
    const store: KnownHostsStore = {
      read: (path) => fileKnownHostsStore.read(path),
      append: async (_path, line) => {
        appended.push(line);
      },
    };
    const entries = await loadKnownHosts(files, store);
    const name = openSshName(host, port);
    const matches = files.flatMap((file) => sshKeygenMatches(name, file));

    const actual: Record<string, Verdict> = {};
    const expected: Record<string, Verdict> = {};
    for (const keyName of keyNames) {
      const key = keys[keyName];
      expected[keyName] = expectedVerdict(matches, key);
      appended.length = 0;
      const verifier = createHostKeyVerifier({
        host,
        port,
        entries,
        recordTo: join(dir, 'unused'),
        store,
      });
      const accepted = verifier.verify(Buffer.from(key.base64, 'base64'));
      verifier.handshakeComplete();
      const rejection = verifier.rejection()?.kind;
      actual[keyName] = accepted ? (appended.length > 0 ? 'unknown' : 'known') : rejection!;
      // A refusal always explains itself; an acceptance never leaves a rejection behind.
      expect(accepted).toBe(rejection === undefined);
    }
    expect(actual).toEqual(expected);
  });

  it('covers every verdict at least once', async () => {
    const entries = await loadKnownHosts(files, fileKnownHostsStore);
    expect(entries.length).toBeGreaterThan(0);
    const seen = new Set<Verdict>();
    for (const [host, port] of queries) {
      const matches = files.flatMap((file) => sshKeygenMatches(openSshName(host, port), file));
      for (const keyName of keyNames) seen.add(expectedVerdict(matches, keys[keyName]));
    }
    expect([...seen].sort()).toEqual(
      ['changed', 'known', 'mismatched-type', 'revoked', 'unknown'].sort()
    );
  });
});
