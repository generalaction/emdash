/**
 * Property tests for Skills.sh search through `CatalogService` (no network: `node:https` is
 * replaced by a generated fake).
 *
 * Laws:
 * 1. Redirects: for every redirect graph (301/302 to absolute, relative or self locations,
 *    missing locations, success and error statuses), a search settles and issues at most
 *    MAX_REDIRECTS (5) requests.
 * 2. Install identity: for every set of search results (sources and skill paths that differ
 *    only in case, punctuation, nesting or a trailing `SKILL.md`), every distinct skill is
 *    listed exactly once, every listed skill gets a valid local skill name, and two different
 *    skills never get the same install name.
 *
 * Guards:
 * - 8b87a941ac fix(skills): harden SkillsService against redirect loops (#799).
 * - 0105676ec3 fix: harden Skills.SH install identity (#2189): skills with the same leaf name
 *   in different paths or sources were installed into the same directory.
 */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import type * as HttpsModule from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { isValidSkillName, normalizeSkillShPath } from '@emdash/core/primitives/skills/api';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let userDataDir: string;
vi.mock('electron', () => ({ app: { getPath: () => userDataDir } }));
vi.mock('@emdash/shared/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

type FakeResponse = { status: number; location?: string; body?: string };
let routes: (url: string) => FakeResponse = () => ({ status: 404 });
let requests = 0;
const MAX_FAKE_REQUESTS = 50;

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof HttpsModule>();
  const get = (url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
    requests += 1;
    // Stops a redirect loop under a mutation; the law below fails long before this.
    if (requests > MAX_FAKE_REQUESTS) throw new Error('fake https: request budget exhausted');
    const route = routes(url);
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
    const headers = route.location === undefined ? {} : { location: route.location };
    const res = Object.assign(new EventEmitter(), { statusCode: route.status, headers });
    queueMicrotask(() => {
      callback(res);
      if (route.body !== undefined) res.emit('data', Buffer.from(route.body));
      res.emit('end');
    });
    return req;
  };
  return { ...actual, get, default: { ...actual, get } };
});

beforeAll(async () => {
  userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emdash-catalog-prop-'));
});
afterAll(async () => {
  await fs.promises.rm(userDataDir, { recursive: true, force: true });
});

const NODES = [
  'https://skills.sh/api/search',
  'https://a.test/x',
  'https://a.test/y/z',
  'https://b.test/',
];

const nodeResponse = fc.oneof(
  fc.record({
    status: fc.constantFrom(301, 302),
    location: fc.oneof(
      fc.constantFrom(...NODES),
      fc.constantFrom('/x', 'y/z', '.', '?q=1', ''),
      fc.constant(undefined)
    ),
  }),
  fc.constant({ status: 200, body: '{"skills":[]}' }),
  fc.constantFrom({ status: 404 }, { status: 500 })
);

/** Map each URL (ignoring its query) to one generated response; unknown URLs redirect home. */
const redirectGraph = fc.array(nodeResponse, { minLength: NODES.length, maxLength: NODES.length });

function routeFor(graph: FakeResponse[]) {
  return (url: string): FakeResponse => {
    const u = new URL(url);
    const key = `${u.origin}${u.pathname}`;
    const index = NODES.findIndex((node) => node === key);
    return index >= 0 ? graph[index]! : { status: 302, location: NODES[0] };
  };
}

const source = fc.constantFrom('acme/tools', 'Acme/Tools', 'acme-tools/x', 'acme/tools-x', 'a.b/c');
const skillPath = fc.constantFrom(
  'pdf',
  'PDF',
  'skills/pdf',
  'other/pdf',
  'skills/pdf/SKILL.md',
  'p_d_f',
  'p-d-f',
  'skills/very-long-skill-name-that-goes-on-and-on-and-on-past-the-limit'
);

let queryCounter = 0;

describe('CatalogService.searchSkillSh', () => {
  it('settles within MAX_REDIRECTS requests for every redirect graph', async () => {
    const { CatalogService } = await import('./catalog-service');
    await fc.assert(
      fc.asyncProperty(redirectGraph, async (graph) => {
        routes = routeFor(graph);
        requests = 0;
        const result = await new CatalogService().searchSkillSh(`query ${queryCounter++}`);
        expect(Array.isArray(result)).toBe(true);
        expect(requests).toBeLessThanOrEqual(5);
      })
    );
  });

  it('gives every listed skill a valid install name of its own', async () => {
    const { CatalogService } = await import('./catalog-service');
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ source, skillId: skillPath }), { minLength: 1, maxLength: 8 }),
        async (entries) => {
          const body = JSON.stringify({
            skills: entries.map((e, i) => ({ id: `id-${i}`, name: e.skillId, ...e })),
          });
          routes = () => ({ status: 200, body });
          requests = 0;
          const skills = await new CatalogService().searchSkillSh(`query ${queryCounter++}`);
          // Every distinct generated skill is listed once, so the install-name checks below
          // cover every result rather than an empty list.
          const expected = new Set(
            entries.map((e) => `skillssh:${e.source}/${normalizeSkillShPath(e.skillId)}`)
          );
          expect(skills.map((skill) => skill.id).sort()).toEqual([...expected].sort());
          const byInstall = new Map<string, string>();
          for (const skill of skills) {
            const installId = skill.installId!;
            expect(isValidSkillName(installId)).toBe(true);
            const owner = byInstall.get(installId);
            if (owner !== undefined) expect(owner).toBe(skill.id);
            byInstall.set(installId, skill.id);
          }
        }
      )
    );
  });
});
