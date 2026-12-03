/**
 * Property tests for matching a git remote to a self-hosted integration instance.
 *
 * Laws, for every instance URL (http or https, any host letter case, no port, the default port
 * or a custom port) and every repository:
 * 1. Every spelling of a remote on that instance (https/http with the instance's port or none,
 *    scp-like, ssh with or without its own port, with or without `.git`, a trailing slash or both,
 *    any host letter case) resolves, and all spellings give the same `owner/repo`.
 * 2. A remote whose host only contains, extends or prefixes the instance host, or an http(s)
 *    remote on another explicit port, is rejected as `unsupported_host`.
 *
 * Guards:
 * - 5f21b7f0b1 fix(repository): read a remote ending in .git/ as the same repository (#3621).
 * - 619383dd9e fix(plugins): keep ports when matching git remotes to integration instances
 *   (#3399): a remote on an instance with a custom port never matched it.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { resolveRemoteRepository } from './repository-remote';

const HOSTS = ['gitlab.example.com', 'git.corp', 'forge.io'];
const hostCase = (host: string) =>
  fc.array(fc.boolean(), { minLength: host.length, maxLength: host.length }).map((upper) =>
    host
      .split('')
      .map((ch, i) => (upper[i] ? ch.toUpperCase() : ch))
      .join('')
  );

const instance = fc.record({
  scheme: fc.constantFrom('http', 'https'),
  host: fc.constantFrom(...HOSTS),
  port: fc.constantFrom<string | null>(null, 'default', '8443', '3000'),
});
type Instance = { scheme: string; host: string; port: string | null };

function instanceUrl(i: Instance, host: string): string {
  const port =
    i.port === 'default' ? (i.scheme === 'https' ? ':443' : ':80') : i.port ? `:${i.port}` : '';
  return `${i.scheme}://${host}${port}`;
}
function effectivePort(i: Instance): string {
  if (i.port && i.port !== 'default') return i.port;
  return i.scheme === 'https' ? '443' : '80';
}

const slug = fc.constantFrom('o/r', 'Org/Repo-1', 'a.b/c_d');
const suffix = fc.constantFrom('', '.git', '/', '.git/');

/** Spellings of `path` on the instance `i`. */
const spelling = (i: Instance, path: string) =>
  fc.tuple(hostCase(i.host), suffix, fc.nat(3)).map(([h, g, kind]) => {
    const port = effectivePort(i);
    switch (kind) {
      case 0: {
        // http(s) remote carrying the instance's port, or none when it is that scheme's default.
        const scheme = port === '443' ? 'https' : port === '80' ? 'http' : i.scheme;
        const defaultPort = scheme === 'https' ? '443' : '80';
        return `${scheme}://${h}${port === defaultPort ? '' : `:${port}`}/${path}${g}`;
      }
      case 1:
        return `git@${h}:${path}${g}`;
      case 2:
        return `ssh://git@${h}:2222/${path}${g}`;
      default:
        return `ssh://git@${h}/${path}${g}`;
    }
  });

describe('resolveRemoteRepository', () => {
  it('resolves every spelling of a remote on the instance to the same repository', () => {
    fc.assert(
      fc.property(
        instance.chain((i) =>
          fc.tuple(
            fc.constant(i),
            hostCase(i.host),
            slug.chain((p) => fc.tuple(fc.constant(p), spelling(i, p), spelling(i, p)))
          )
        ),
        ([i, instanceHost, [path, a, b]]) => {
          const url = instanceUrl(i, instanceHost);
          const ra = resolveRemoteRepository(a, url, 'Forge');
          const rb = resolveRemoteRepository(b, url, 'Forge');
          expect(ra).toEqual({ success: true, data: expect.objectContaining({ slug: path }) });
          expect(rb).toEqual(ra);
        }
      )
    );
  });

  it('rejects remotes on look-alike hosts and on other ports', () => {
    fc.assert(
      fc.property(
        instance,
        slug,
        fc.constantFrom(
          (h: string) => `evil${h}`,
          (h: string) => `${h}.evil.io`,
          (h: string) => `x.${h}`,
          (h: string) => h.slice(0, -1)
        ),
        fc.constantFrom('https', 'http'),
        fc.boolean(),
        (i, path, lookAlike, scheme, otherPort) => {
          const url = instanceUrl(i, i.host);
          const remote = otherPort
            ? `${scheme}://${i.host}:${effectivePort(i) === '9999' ? '9998' : '9999'}/${path}`
            : `${scheme}://${lookAlike(i.host)}/${path}`;
          const result = resolveRemoteRepository(remote, url, 'Forge');
          expect(result.success).toBe(false);
          if (!result.success) expect(result.error.type).toBe('unsupported_host');
        }
      )
    );
  });
});
