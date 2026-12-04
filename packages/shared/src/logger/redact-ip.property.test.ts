/**
 * Properties of IP address redaction (`redactAll`), for every IPv6 address in every RFC 4291/5952
 * text form (full, `::`-compressed, upper case, IPv4-embedded, with a zone, bracketed with a port,
 * after a `key:` or before a `:port`), and every IPv4 address, in any surrounding text, raw and
 * serialized:
 * - the address, and nothing around it, is replaced by `[REDACTED_IP]` (a port or `key:` prefix
 *   outside the address is kept), so no group of it survives;
 * - clock times and ratios (`12:34:56`, `1:2`) are not masked.
 *
 * Guards (each fails with the defect put back):
 * - 454f7f5fb0 (#3484) only uncompressed IPv6 was masked (`aaaa::…` kept), and times were masked
 * - 7811ac6909 (#3484) an IPv6 address after a `key:` prefix (`host:1a00:…`) was left whole
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { redactAll } from './redact';

/** A group that is not all zeros, so it is never written away by `::` compression. */
const group = fc.stringMatching(/^[1-9a-f][0-9a-f]{3}$/);

/** `masked` is the address text as redaction writes it. */
type Address = { text: string; groups: string[]; masked: string; embedsV4?: boolean };

const IP = '[REDACTED_IP]';

const ipv6 = fc
  .tuple(
    fc.array(group, { minLength: 8, maxLength: 8 }),
    fc.nat(7),
    // At most seven zero groups: `::` alone holds no group to mask.
    fc.nat(7),
    fc.boolean(),
    fc.boolean(),
    fc.tuple(fc.nat(255), fc.nat(255), fc.nat(255), fc.nat(255))
  )
  .map(([groups, zerosAt, zerosLength, upper, embedV4, v4]): Address => {
    // Zero a run of groups and compress it to `::`.
    const length = Math.min(zerosLength, 8 - zerosAt);
    const kept = groups.map((g, i) => (i >= zerosAt && i < zerosAt + length ? '0' : g));
    let parts = [...kept];
    let tail = '';
    if (embedV4 && zerosAt + length <= 6) {
      parts = parts.slice(0, 6);
      tail = v4.join('.');
    }
    let text =
      length >= 2
        ? `${parts.slice(0, zerosAt).join(':')}::${parts.slice(zerosAt + length).join(':')}`
        : parts.join(':');
    if (tail) text = text.endsWith(':') ? `${text}${tail}` : `${text}:${tail}`;
    if (upper) text = text.toUpperCase();
    const significant = parts.filter((g) => g !== '0');
    return {
      text,
      groups: upper ? significant.map((g) => g.toUpperCase()) : significant,
      masked: IP,
      embedsV4: tail !== '',
    };
  });

const ipv6Form = fc
  .tuple(ipv6, fc.constantFrom('', 'zone', 'bracket-port', 'key', 'port'))
  .map(([address, form]): Address => {
    switch (form) {
      case 'zone':
        return { ...address, text: `${address.text}%eth0` };
      case 'bracket-port':
        return { ...address, text: `[${address.text}]:8443`, masked: `${IP}:8443` };
      case 'key':
        return { ...address, text: `host:${address.text}`, masked: `host:${IP}` };
      case 'port':
        // `:22` is one more hex group unless the address ends in an IPv4 part.
        return {
          ...address,
          text: `${address.text}:22`,
          masked: address.embedsV4 ? `${IP}:22` : IP,
        };
      default:
        return address;
    }
  });

const ipv4 = fc
  .tuple(
    fc.integer({ min: 1, max: 255 }),
    fc.nat(255),
    fc.nat(255),
    fc.integer({ min: 1, max: 255 })
  )
  .map((octets): Address => ({
    text: octets.join('.'),
    groups: octets.map(String).filter((octet) => octet.length > 1),
    masked: IP,
  }));

const before = fc.constantFrom('', 'connect to ', 'addr=', '(', '"', 'peer ', '\n', 'from: ');
const after = fc.constantFrom('', ' failed', ')', '"', ',', '.', '\n');

function serialize(text: string, depth: number): string {
  return depth ? JSON.stringify({ msg: text }) : text;
}

describe('IP address redaction', () => {
  it('masks every group of every address form in any context', () => {
    fc.assert(
      fc.property(
        fc.oneof(ipv6Form, ipv4),
        before,
        after,
        fc.integer({ min: 0, max: 1 }),
        (address, lead, tail, depth) => {
          const out = redactAll(serialize(`${lead}${address.text}${tail}`, depth));
          expect(out).toBe(serialize(`${lead}${address.masked}${tail}`, depth));
          // Placeholders are set aside first: `[REDACTED_IP]` itself spells the group `EDAC`.
          const kept = out.replace(/\[REDACTED(?:_[A-Z_]+)?\]/g, '\u0000');
          for (const g of address.groups) expect(kept).not.toContain(g);
        }
      )
    );
  });

  it('leaves clock times and ratios alone', () => {
    const two = fc.integer({ min: 0, max: 23 }).map((n) => String(n).padStart(2, '0'));
    const sixty = fc.integer({ min: 0, max: 59 }).map((n) => String(n).padStart(2, '0'));
    const time = fc.oneof(
      fc.tuple(two, sixty, sixty).map((parts) => parts.join(':')),
      fc.tuple(two, sixty).map((parts) => parts.join(':')),
      fc
        .tuple(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 1, max: 99 }))
        .map(([a, b]) => `${a}:${b}`)
    );
    fc.assert(
      fc.property(time, before, after, (t, lead, tail) => {
        const text = `${lead}${t}${tail}`;
        expect(redactAll(text)).toBe(text);
      })
    );
  });
});
