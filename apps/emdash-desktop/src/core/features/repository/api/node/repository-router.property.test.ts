/**
 * Property tests for routing git remotes to repository integrations.
 *
 * Laws, for every set of repository plugins (declared hosts, host probes that accept, reject
 * or cannot reach a host) and every set of connected accounts (or a failing account store):
 * 1. Spelling: every spelling of the same repository remote (https, http, explicit :443, ssh
 *    with and without port 22, scp-like, with and without `.git` or a trailing slash, any host
 *    letter case, surrounding whitespace, a trailing `.git/`) routes to the same result.
 * 2. No substring routing: a successful route to integration X means the remote's host is one
 *    of X's declared hosts, a host of one of X's accounts, or a host X's probe accepted. Hosts
 *    such as `evilgithub.com` or `github.com.evil.io` never route by a declared `github.com`.
 * 3. Fail closed: when the host is not declared by any plugin and any plugin's account store
 *    fails, routing reports `account_lookup_failed` naming exactly the failing integrations.
 * 4. `pullRequestRepositoryUrls` never rejects; it returns exactly the repository URLs of the
 *    remotes that route to a pull-request integration, whatever other remotes do.
 *
 * Guards:
 * - 5f21b7f0b1 fix(repository): read a remote ending in .git/ as the same repository (#3621).
 * - 968ce2867b fix(repository): fail closed on account lookup errors (#3441).
 * - 4408b55e05 fix(repository): keep routing remotes when one provider fails to list accounts
 *   (#3441).
 */
import {
  normalizeRepositoryHost,
  parseRepositoryRef,
} from '@emdash/core/primitives/repository/api';
import {
  defineRepositoryPlugin,
  registerRepositoryPluginBehavior,
  type RepositoryHostProbeResult,
  type RepositoryPluginProvider,
} from '@emdash/plugins/repository';
import { err, ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { pullRequestRepositoryUrls } from './pull-request-routing';
import { RepositoryRouter, type RepositoryRouteResult } from './repository-router';

vi.mock('@emdash/shared/logger', () => ({
  log: { warn: vi.fn(), child: vi.fn(() => ({})) },
}));

const HOSTS = [
  'github.com',
  'gitlab.com',
  'git.example.com',
  'evilgithub.com',
  'github.com.evil.io',
  'gitlab.com.example.com',
];
const IDS = ['github', 'gitlab', 'forgejo'];

type PluginSpec = {
  id: string;
  knownHosts: string[];
  probe: 'none' | { accepts: string[]; unreachable: string[] };
  accounts: string[] | 'fails';
};

const hostCase = (host: string) =>
  fc.array(fc.boolean(), { minLength: host.length, maxLength: host.length }).map((upper) =>
    host
      .split('')
      .map((ch, i) => (upper[i] ? ch.toUpperCase() : ch))
      .join('')
  );

const pluginSpec = (id: string): fc.Arbitrary<PluginSpec> =>
  fc.record({
    id: fc.constant(id),
    knownHosts: fc.subarray(['github.com', 'gitlab.com'], { maxLength: 1 }),
    probe: fc.oneof(
      fc.constant('none' as const),
      fc.record({
        accepts: fc.subarray(HOSTS, { maxLength: 2 }),
        unreachable: fc.subarray(HOSTS, { maxLength: 1 }),
      })
    ),
    accounts: fc.oneof(
      {
        weight: 4,
        arbitrary: fc
          .subarray(HOSTS, { maxLength: 2 })
          .chain((hs) => fc.tuple(...hs.map(hostCase))),
      },
      { weight: 1, arbitrary: fc.constant('fails' as const) }
    ),
  });

// Distinct declared hosts: two plugins declaring the same host is a registry error.
const plugins = fc.tuple(...IDS.map(pluginSpec)).filter((specs) => {
  const declared = specs.flatMap((s) => s.knownHosts);
  return new Set(declared).size === declared.length;
});

function buildPlugin(spec: PluginSpec): RepositoryPluginProvider {
  const definition = defineRepositoryPlugin(
    { integrationId: spec.id },
    { repository: { knownHosts: spec.knownHosts } },
    {}
  );
  const probe = spec.probe;
  return registerRepositoryPluginBehavior(definition, {
    repository: {
      listOwners: async () => ok([]),
      createRepository: async () => err({ type: 'generic', message: 'unused' }),
      deleteRepository: async () => ok(),
      ...(probe === 'none'
        ? {}
        : {
            probeHost: async (_ctx, host): Promise<RepositoryHostProbeResult> => {
              if (probe.unreachable.includes(host))
                return err({ type: 'host_unreachable', host, message: 'down' });
              return probe.accepts.includes(host)
                ? ok()
                : err({ type: 'unsupported_host', host, message: 'no' });
            },
          }),
    },
  });
}

function makeRouter(specs: PluginSpec[]) {
  const built = specs.map(buildPlugin);
  return new RepositoryRouter({
    plugins: () => built,
    listAccounts: async (id) => {
      const accounts = specs.find((s) => s.id === id)!.accounts;
      if (accounts === 'fails') throw new Error('account store unavailable');
      return accounts.map((host) => ({ host }));
    },
    now: () => 0,
  });
}

const slug = fc.constantFrom('o/r', 'Org/Repo-1', 'group/sub/project', 'a.b/c_d');

/** Spellings of the repository `slug` on `host` that name the same remote. */
const spelling = (host: string, path: string) =>
  fc
    .tuple(
      hostCase(host),
      fc.constantFrom('', '.git', '/', '.git/'),
      fc.constantFrom(
        (h: string, p: string, g: string) => `https://${h}/${p}${g}`,
        (h: string, p: string, g: string) => `http://${h}/${p}${g}`,
        (h: string, p: string, g: string) => `https://${h}:443/${p}${g}`,
        (h: string, p: string, g: string) => `git@${h}:${p}${g}`,
        (h: string, p: string, g: string) => `ssh://git@${h}/${p}${g}`,
        (h: string, p: string, g: string) => `ssh://git@${h}:22/${p}${g}`,
        (h: string, p: string, g: string) => `  https://${h}/${p}${g}\n`
      )
    )
    .map(([h, g, format]) => format(h, path, g));

const remotePair = fc
  .tuple(fc.constantFrom(...HOSTS), slug)
  .chain(([host, path]) => fc.tuple(fc.constant(host), spelling(host, path), spelling(host, path)));

function declaredOrConnectedOrProbed(spec: PluginSpec, host: string): boolean {
  const accounts = spec.accounts === 'fails' ? [] : spec.accounts;
  return (
    spec.knownHosts.includes(host) ||
    accounts.some((h) => normalizeRepositoryHost(h) === host) ||
    (spec.probe !== 'none' && spec.probe.accepts.includes(host))
  );
}

describe('RepositoryRouter', () => {
  it('routes every spelling of the same remote the same way', async () => {
    await fc.assert(
      fc.asyncProperty(plugins, remotePair, async (specs, [, a, b]) => {
        const router = makeRouter(specs);
        expect(await router.route(a)).toEqual(await router.route(b));
        expect(await makeRouter(specs).route(b)).toEqual(await router.route(a));
      })
    );
  });

  it('never routes by substring and fails closed on account store errors', async () => {
    await fc.assert(
      fc.asyncProperty(plugins, remotePair, async (specs, [host, remote]) => {
        const result = await makeRouter(specs).route(remote);
        expect(parseRepositoryRef(remote)?.host).toBe(host);
        if (result.success) {
          const spec = specs.find((s) => s.id === result.data.integrationId)!;
          expect(declaredOrConnectedOrProbed(spec, host)).toBe(true);
        }
        const declared = specs.some((s) => s.knownHosts.includes(host));
        const failing = specs.filter((s) => s.accounts === 'fails').map((s) => s.id);
        if (!declared && failing.length > 0) {
          expect(result).toEqual(
            err({ type: 'account_lookup_failed', host, integrationIds: failing })
          );
        }
      })
    );
  });

  it('pullRequestRepositoryUrls keeps the routable remotes whatever the others do', async () => {
    type Outcome = 'pr' | 'no-pr' | 'error' | 'rejects';
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.tuple(
            fc.constantFrom('o/a', 'o/b', 'o/c', 'o/d'),
            fc.constantFrom<Outcome>('pr', 'no-pr', 'error', 'rejects')
          ),
          {
            maxLength: 4,
            selector: ([path]) => path,
          }
        ),
        async (remotes) => {
          const urlOf = (path: string) => `https://github.com/${path}`;
          const outcome = new Map(remotes.map(([path, o]) => [urlOf(path), o]));
          const route = async (url: string): Promise<RepositoryRouteResult> => {
            const o = outcome.get(url)!;
            if (o === 'rejects') throw new Error('route failed');
            if (o === 'error') return err({ type: 'no_integration_for_host', host: 'github.com' });
            return ok({ integrationId: o, repository: parseRepositoryRef(url)! });
          };
          const urls = await pullRequestRepositoryUrls(
            route,
            remotes.map(([path]) => urlOf(path)),
            (id) => id === 'pr'
          );
          expect(urls.sort()).toEqual(
            remotes
              .filter(([, o]) => o === 'pr')
              .map(([path]) => urlOf(path))
              .sort()
          );
        }
      )
    );
  });
});
