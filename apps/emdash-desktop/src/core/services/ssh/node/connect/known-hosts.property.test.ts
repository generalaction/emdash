import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { judgeHostKey, knownHostsName, parseKnownHosts } from './known-hosts';

// Law: a known_hosts decision depends on the host, not on how it is spelled. For every host
// (DNS name, IPv4 or IPv6) and port, and every two equivalent spellings of that host —
// ASCII case changes; IPv4 as a dotted quad or in the short, octal-free or hex forms
// inet_aton accepts; IPv6 in long, compressed, upper-case or bracketed form — a key recorded
// under one spelling (`knownHostsName(a, port)`) is judged `known` when the same key is
// presented under the other spelling, and `changed` when another key of the same type is.
//
// Guards:
// - 688e2af87e (#3373 "close host-key review gaps"): hostnames were not lowercased, so a
//   line recorded for dev.example.com missed a connection to Dev.Example.com and the host
//   was trusted as first-seen.
// - d05ac1684c: an IPv6 address was looked up in its long spelling and missed the short
//   line OpenSSH writes, again trusting the host as first-seen.

const labelArb = fc.stringMatching(/^[a-z][a-z0-9-]{0,6}[a-z0-9]$/);
const caseVariant = (value: string, mask: number[]) =>
  value
    .split('')
    .map((ch, i) => (mask[i % mask.length] ? ch.toUpperCase() : ch))
    .join('');

type Spellings = { a: string; b: string };

const dnsArb: fc.Arbitrary<Spellings> = fc
  .tuple(
    fc.array(labelArb, { minLength: 2, maxLength: 3 }),
    fc.array(fc.nat(1), { minLength: 1, maxLength: 8 }),
    fc.array(fc.nat(1), { minLength: 1, maxLength: 8 })
  )
  .map(([labels, m1, m2]) => {
    const name = labels.join('.');
    return { a: caseVariant(name, m1), b: caseVariant(name, m2) };
  });

const ipv4Arb: fc.Arbitrary<Spellings> = fc
  .tuple(
    fc.integer({ min: 1, max: 223 }),
    fc.nat(255),
    fc.nat(255),
    fc.integer({ min: 1, max: 254 })
  )
  .chain(([w, x, y, z]) => {
    const dotted = `${w}.${x}.${y}.${z}`;
    const forms = [
      dotted,
      `${w}.${x}.${y * 256 + z}`,
      `${w}.${(x << 16) + y * 256 + z}`,
      `0x${w.toString(16)}.${x}.${y}.${z}`,
    ];
    return fc.record({ a: fc.constantFrom(...forms), b: fc.constantFrom(...forms) });
  });

const ipv6Arb: fc.Arbitrary<Spellings> = fc
  .array(fc.nat(0xffff), { minLength: 8, maxLength: 8 })
  .chain((groups) => {
    // Force a zero run so a compressed spelling exists.
    const g = [...groups];
    g[3] = 0;
    g[4] = 0;
    const long = g.map((n) => n.toString(16).padStart(4, '0')).join(':');
    const short = [
      ...g.slice(0, 3).map((n) => n.toString(16)),
      '',
      ...g.slice(5).map((n) => n.toString(16)),
    ]
      .join(':')
      .replace(/:{3,}/, '::');
    const forms = [long, short, long.toUpperCase(), `[${long}]`, `[${short}]`];
    return fc.record({ a: fc.constantFrom(...forms), b: fc.constantFrom(...forms) });
  });

const ed25519Key = (seed: Buffer) => {
  const type = Buffer.from('ssh-ed25519');
  const body = Buffer.alloc(4 + type.length + 4 + 32);
  body.writeUInt32BE(type.length, 0);
  type.copy(body, 4);
  body.writeUInt32BE(32, 4 + type.length);
  seed.copy(body, 8 + type.length);
  return body;
};

describe('known_hosts verdicts across host spellings (property)', () => {
  it('records under one spelling and judges the same under every equivalent spelling', () => {
    fc.assert(
      fc.property(
        fc.oneof(dnsArb, ipv4Arb, ipv6Arb),
        fc.oneof(fc.constant(22), fc.integer({ min: 1, max: 65535 })),
        fc
          .tuple(
            fc.uint8Array({ minLength: 32, maxLength: 32 }),
            fc.uint8Array({ minLength: 32, maxLength: 32 })
          )
          .filter(([first, second]) => Buffer.compare(first, second) !== 0),
        ({ a, b }, port, [keyBytes, otherBytes]) => {
          const key = ed25519Key(Buffer.from(keyBytes));
          const other = ed25519Key(Buffer.from(otherBytes));
          const line = `${knownHostsName(a, port)} ssh-ed25519 ${key.toString('base64')}\n`;
          const entries = parseKnownHosts(line, '/known_hosts');
          expect(knownHostsName(b, port)).toBe(knownHostsName(a, port));
          expect(judgeHostKey(entries, knownHostsName(b, port), key).kind).toBe('known');
          expect(judgeHostKey(entries, knownHostsName(b, port), other).kind).toBe('changed');
        }
      )
    );
  });
});
