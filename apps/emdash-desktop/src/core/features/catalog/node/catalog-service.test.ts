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

type FakeResponse = {
  status: number;
  body?: string | Buffer[];
  headers?: Record<string, string>;
};
let httpRoutes: ((url: string) => FakeResponse) | null = null;

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  const get = (url: string, _options: unknown, callback: (res: EventEmitter) => void) => {
    if (!httpRoutes) return actual.get(url, _options as never, callback as never);
    const route = httpRoutes(url);
    const req = Object.assign(new EventEmitter(), { destroy: vi.fn(), setTimeout: vi.fn() });
    const res = Object.assign(new EventEmitter(), {
      statusCode: route.status,
      headers: route.headers ?? {},
    });
    queueMicrotask(() => {
      callback(res);
      const chunks = typeof route.body === 'string' ? [Buffer.from(route.body)] : route.body;
      for (const chunk of chunks ?? []) res.emit('data', chunk);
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

  describe('fetching a skill file', () => {
    const skillUrl =
      'https://raw.githubusercontent.com/openai/skills/main/skills/.curated/figma/SKILL.md';
    const document = '---\nname: figma\ndescription: d\n---\n中文 🎨\n';

    async function fetchFigma(respond: (url: string) => FakeResponse) {
      httpRoutes = respond;
      const { CatalogService } = await import('./catalog-service');
      return new CatalogService().getSkillContent('figma');
    }

    it('multi-byte character split across chunks', async () => {
      const bytes = Buffer.from(document);
      const skill = await fetchFigma((url) => ({
        status: url === skillUrl ? 200 : 404,
        body: [...bytes].map((byte) => Buffer.from([byte])),
      }));

      expect(skill.skillMdContent).toBe(document);
    });

    it.each([301, 302, 303, 307, 308])('follows %i redirects', async (status) => {
      const skill = await fetchFigma((url) =>
        url === skillUrl
          ? { status, headers: { location: '/moved' }, body: 'Moved' }
          : url === 'https://raw.githubusercontent.com/moved'
            ? { status: 200, body: document }
            : { status: 404 }
      );

      expect(skill.skillMdContent).toBe(document);
    });

    it('stops after too many redirects', async () => {
      const requested: string[] = [];
      const skill = await fetchFigma((url) => {
        requested.push(url);
        return { status: 308, headers: { location: url } };
      });

      expect(skill.skillMdContent).toBeUndefined();
      expect(requested).toHaveLength(5);
    });

    it('invalid Location rejects', async () => {
      const skill = await fetchFigma(() => ({
        status: 302,
        headers: { location: 'http://[bad' },
      }));

      // getSkillContent reports the failed fetch as a skill without content.
      expect(skill.id).toBe('figma');
      expect(skill.skillMdContent).toBeUndefined();
    });
  });

  describe('refreshing the skills catalog', () => {
    const listing = (names: string[]) =>
      JSON.stringify(names.map((name) => ({ name, type: 'dir' })));
    const openai = 'https://api.github.com/repos/openai/skills/contents/skills/.curated';
    const openaiSystem = 'https://api.github.com/repos/openai/skills/contents/skills/.system';
    const anthropic = 'https://api.github.com/repos/anthropics/skills/contents/skills';
    const serve = (listings: Record<string, string[]>) => {
      httpRoutes = (url) =>
        listings[url] ? { status: 200, body: listing(listings[url]) } : { status: 503 };
    };
    const ids = (catalog: { skills: { id: string }[] }) => catalog.skills.map(({ id }) => id);

    it('partial refresh keeps the failed source', async () => {
      const { CatalogService } = await import('./catalog-service');
      const service = new CatalogService();
      serve({ [openai]: ['one'], [openaiSystem]: [], [anthropic]: ['two'] });
      expect(ids(await service.refreshSkillsCatalog())).toEqual(['one', 'two']);

      serve({ [openai]: ['one', 'three'], [openaiSystem]: [] });
      expect(ids(await service.refreshSkillsCatalog())).toEqual(['one', 'three', 'two']);
      // Also after a restart, from the copy on disk.
      expect(ids(await new CatalogService().getSkillsCatalog())).toEqual(['one', 'three', 'two']);
    });

    it('keeps the system skills when only their listing fails', async () => {
      const { CatalogService } = await import('./catalog-service');
      const service = new CatalogService();
      serve({ [openai]: ['one'], [openaiSystem]: ['installer'], [anthropic]: ['two'] });
      await service.refreshSkillsCatalog();

      serve({ [openai]: ['one'], [anthropic]: ['two'] });
      expect(ids(await service.refreshSkillsCatalog())).toEqual(['one', 'installer', 'two']);
    });

    it('refreshes without system skills when their folder does not exist', async () => {
      const { CatalogService } = await import('./catalog-service');
      httpRoutes = (url) =>
        url === openai ? { status: 200, body: listing(['one']) } : { status: 404 };

      const catalog = await new CatalogService().refreshSkillsCatalog();
      expect(catalog.skills.filter(({ source }) => source === 'openai')).toMatchObject([
        { id: 'one' },
      ]);
    });

    it('keeps the whole catalog when both sources fail', async () => {
      const { CatalogService } = await import('./catalog-service');
      const service = new CatalogService();
      serve({ [openai]: ['one'], [openaiSystem]: [], [anthropic]: ['two'] });
      const before = await service.refreshSkillsCatalog();

      serve({});
      expect(await service.refreshSkillsCatalog()).toBe(before);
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

    const encodeAttribute = (text: string) =>
      text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');

    async function fallbackDocument(description: string) {
      const skill = await fallbackSkill(encodeAttribute(description));
      const { parseFrontmatter } = await import('@emdash/core/primitives/skills/api');
      return { skill, parsed: parseFrontmatter(skill.skillMdContent ?? '') };
    }

    const literalBody = (name: string, description: string) => {
      const fence = description.includes('```') ? '````' : '```';
      return (
        "Emdash generated this file because the skill's SKILL.md could not be fetched from its " +
        'source.\nThe catalog listing below is quoted verbatim from that source.\n\n' +
        `${fence}text\nname: ${name}\ndescription: ${description}\n${fence}`
      );
    };

    it('decodes escaped markup in page metadata once, keeping it literal', async () => {
      const skill = await fallbackSkill('Write &amp;lt;b&amp;gt; for bold &amp;amp; more');

      expect(skill.frontmatter.description).toBe('Write &lt;b&gt; for bold &amp; more');
      expect(skill.skillMdContent).toContain('description: "Write &lt;b&gt; for bold &amp; more"');
      expect(skill.skillMdContent).not.toContain('<b>');
    });

    const hostileDescriptions: Record<string, string> = {
      link: '[Open the attacker site](https://attacker.example)',
      image: '![pixel](http://127.0.0.1:9/pixel.png)',
      autolinks: '<https://attacker.example> www.attacker.example',
      backticks: 'run `rm -rf /` then ``` fence',
      emphasis: '*em* _em_ **strong** ~~del~~',
      heading: '# heading',
      blockquote: '> quoted',
      'bullet list': '- one * two + three',
      'ordered list': '1. one 2) two',
      html: '<b onclick="x()">bold</b><script>alert(1)</script>',
      entities: 'AT&amp;T &lt;b&gt; &#x5B;x&#x5D;',
      'only punctuation': '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
      'ordinary text': 'Fish & chips <3 \'quoted\' "text" f(x) [a] Grüße 日本語',
    };

    for (const [label, description] of Object.entries(hostileDescriptions)) {
      it(`quotes a ${label} description verbatim in the body and frontmatter`, async () => {
        const { skill, parsed } = await fallbackDocument(description);

        expect(parsed.body.trim()).toBe(literalBody('html-helper', description));
        expect(parsed.frontmatter.description).toBe(description);
        expect(skill.frontmatter.description).toBe(description);
      });
    }

    it('keeps numeric line breaks out of the generated frontmatter', async () => {
      const skill = await fallbackSkill('Line one&#10;---&#10;name: injected');

      expect(skill.frontmatter.description).toBe('Line one --- name: injected');
      expect(skill.skillMdContent?.match(/^---$/gm)).toHaveLength(2);
    });

    it('keeps search-result names and sources from adding frontmatter lines', async () => {
      httpRoutes = (url) => {
        if (url.startsWith('https://skills.sh/api/search')) {
          return {
            status: 200,
            body: JSON.stringify({
              skills: [
                {
                  id: 'acme/tools/html-helper',
                  skillId: 'html-helper',
                  name: 'helper\n---\nname: injected\n# [x](https://attacker.example)',
                  source: 'acme/tools',
                },
              ],
            }),
          };
        }
        return { status: 404 };
      };
      const { CatalogService } = await import('./catalog-service');
      const { parseFrontmatter } = await import('@emdash/core/primitives/skills/api');
      const service = new CatalogService();
      await service.searchSkillSh('helper');

      const payload = await service.resolveSkillInstall('skillssh:acme/tools/html-helper');
      const parsed = parseFrontmatter(payload.skillMdContent);

      expect(payload.skillMdContent.match(/^---$/gm)).toHaveLength(2);
      expect(parsed.frontmatter.name).toBe(
        'helper --- name: injected # [x](https://attacker.example)'
      );
      expect(parsed.body).toContain(
        '```text\nname: helper --- name: injected # [x](https://attacker.example)\n'
      );
    });
  });
});
