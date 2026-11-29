import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let userDataDir: string;

vi.mock('electron', () => ({
  app: {
    getPath: () => userDataDir,
  },
}));

type FakeResponse = { status: number; body?: string };
let httpRoutes: ((url: string) => FakeResponse) | null = null;

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const get = (url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
    if (!httpRoutes) return actual.get(url, _options as never, callback as never);
    const route = httpRoutes(url);
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
    const res = Object.assign(new EventEmitter(), { statusCode: route.status, headers: {} });
    queueMicrotask(() => {
      callback(res);
      if (route.body !== undefined) res.emit('data', Buffer.from(route.body));
      res.emit('end');
    });
    return req;
  };
  return { ...actual, get, default: { ...actual, get } };
});

vi.mock('@emdash/shared/logger', () => ({
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

describe('CatalogService', () => {
  beforeEach(async () => {
    userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'emdash-catalog-'));
  });

  afterEach(async () => {
    httpRoutes = null;
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('loads bundled skills as raw catalog entries without installed state merging', async () => {
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const catalog = await service.getSkillsCatalog();

    expect(catalog.skills.length).toBeGreaterThan(0);
    expect(catalog.skills.every((skill) => skill.installed === false)).toBe(true);
  });

  it('resolves a cached skill to an agent-config install payload', async () => {
    const catalogDir = path.join(userDataDir, 'catalog');
    await fs.promises.mkdir(catalogDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(catalogDir, 'skills-catalog-index.json'),
      JSON.stringify({
        version: 2,
        lastUpdated: '2026-01-01T00:00:00.000Z',
        skills: [
          {
            id: 'cached-skill',
            displayName: 'Cached Skill',
            description: 'Cached description',
            source: 'openai',
            frontmatter: { name: 'cached-skill', description: 'Cached description' },
            installed: false,
            skillMdContent:
              '---\nname: cached-skill\ndescription: Cached description\n---\nUse it.\n',
          },
        ],
      })
    );
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const payload = await service.resolveSkillInstall('cached-skill');

    expect(payload).toMatchObject({
      id: 'cached-skill',
      installId: 'cached-skill',
      source: 'openai',
    });
    expect(payload.skillMdContent).toContain('---');
  });

  it('returns the curated in-source MCP catalog by default', async () => {
    const { CatalogService } = await import('./catalog-service');
    const service = new CatalogService();

    const catalog = await service.getMcpCatalog();

    expect(catalog.length).toBeGreaterThan(0);
    expect(catalog.find((entry) => entry.key === 'playwright')).toMatchObject({
      name: 'Playwright',
      defaultConfig: { command: 'npx' },
    });
  });

  describe('Skills.sh page description fallback', () => {
    function serveSkillShPage(metaContent: string) {
      const requested: string[] = [];
      httpRoutes = (url) => {
        requested.push(url);
        if (url.startsWith('https://raw.githubusercontent.com/')) return { status: 404 };
        if (url.startsWith('https://api.github.com/')) return { status: 200, body: '{"tree":[]}' };
        if (url === 'https://skills.sh/acme/tools/html-helper') {
          return {
            status: 200,
            body: `<html><head><meta name="description" content="${metaContent}"></head></html>`,
          };
        }
        return { status: 404 };
      };
      return requested;
    }

    async function fallbackSkill(metaContent: string) {
      const requested = serveSkillShPage(metaContent);
      const { CatalogService } = await import('./catalog-service');
      const skill = await new CatalogService().getSkillContent('skillssh:acme/tools/html-helper');
      expect(requested).toContain('https://skills.sh/acme/tools/html-helper');
      return skill;
    }

    it('decodes escaped markup in page metadata once, keeping it literal', async () => {
      const skill = await fallbackSkill('Write &amp;lt;b&amp;gt; for bold &amp;amp; more');

      expect(skill.frontmatter.description).toBe('Write &lt;b&gt; for bold &amp; more');
      expect(skill.skillMdContent).toContain('description: "Write &lt;b&gt; for bold &amp; more"');
      expect(skill.skillMdContent).toContain('\\&lt;b\\&gt; for bold \\&amp; more');
      expect(skill.skillMdContent).not.toContain('<b>');
    });

    it('keeps ordinary descriptions with entities, prose brackets, and non-ASCII text', async () => {
      const skill = await fallbackSkill(
        'Fish &amp; chips &lt;3 &#x27;quoted&#x27; &quot;text&quot; Grüße 日本語'
      );

      expect(skill.frontmatter.description).toBe('Fish & chips <3 \'quoted\' "text" Grüße 日本語');
      expect(skill.skillMdContent).toContain(
        '# html-helper\n\nFish \\& chips \\<3 \'quoted\' "text" Grüße 日本語\n'
      );
    });

    it('keeps numeric line breaks out of the generated frontmatter', async () => {
      const skill = await fallbackSkill('Line one&#10;---&#10;name: injected');

      expect(skill.frontmatter.description).toBe('Line one --- name: injected');
      expect(skill.skillMdContent?.match(/^---$/gm)).toHaveLength(2);
    });
  });
});
