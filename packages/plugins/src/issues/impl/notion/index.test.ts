import { noopLogger } from '@emdash/shared/logger';
import type { PageObjectResponse } from '@notionhq/client';
import type * as NotionSdk from '@notionhq/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatNotionContext } from './context';
import { provider } from './index';

const notionSdk = vi.hoisted(() => ({
  blocksChildrenList: vi.fn(),
  pagesRetrieve: vi.fn(),
  search: vi.fn(),
}));

vi.mock('@notionhq/client', async (importOriginal) => {
  const actual = await importOriginal<typeof NotionSdk>();
  return {
    ...actual,
    Client: class {
      blocks = { children: { list: notionSdk.blocksChildrenList } };
      pages = { retrieve: notionSdk.pagesRetrieve };
      search = notionSdk.search;
    },
  };
});

const issues = provider.behavior.issues;
if (!issues) throw new Error('Notion issues behavior is not registered');
if (!issues.getIssue) throw new Error('Notion getIssue behavior is not registered');
const getIssue = issues.getIssue;

const host = { log: noopLogger, credentials: { apiToken: 'ntn_valid' } };

function notionPage(
  id: string,
  title: string,
  parentType: 'database_id' | 'data_source_id' | 'page_id' | 'workspace' = 'database_id'
): PageObjectResponse {
  const parent =
    parentType === 'workspace'
      ? { type: 'workspace' as const, workspace: true }
      : { type: parentType, [parentType]: `${parentType}-1` };

  return {
    object: 'page',
    id,
    created_time: '2026-01-01T00:00:00.000Z',
    last_edited_time: '2026-01-02T00:00:00.000Z',
    created_by: { object: 'user', id: 'user-1' },
    last_edited_by: { object: 'user', id: 'user-1' },
    cover: null,
    icon: null,
    parent,
    archived: false,
    in_trash: false,
    is_locked: false,
    properties: {
      Name: {
        id: 'title',
        type: 'title',
        title: title
          ? [
              {
                type: 'text',
                plain_text: title,
                href: null,
                annotations: {
                  bold: false,
                  italic: false,
                  strikethrough: false,
                  underline: false,
                  code: false,
                  color: 'default',
                },
                text: { content: title, link: null },
              },
            ]
          : [],
      },
    },
    url: `https://www.notion.so/${id}`,
    public_url: null,
    request_id: 'request-1',
  } as unknown as PageObjectResponse;
}

function richText(text: string) {
  return [
    {
      type: 'text',
      plain_text: text,
      href: null,
      annotations: {
        bold: false,
        italic: false,
        strikethrough: false,
        underline: false,
        code: false,
        color: 'default',
      },
      text: { content: text, link: null },
    },
  ];
}

function paragraphBlock(id: string, text: string) {
  return {
    object: 'block',
    id,
    type: 'paragraph',
    paragraph: { rich_text: richText(text), color: 'default' },
  };
}

describe('notion issues plugin', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists only titled database pages by default', async () => {
    notionSdk.search.mockResolvedValueOnce({
      object: 'list',
      results: [
        notionPage('task-page', 'Implement onboarding', 'database_id'),
        notionPage('plain-page', 'Team notes', 'page_id'),
        notionPage('untitled-page', '', 'database_id'),
      ],
      next_cursor: null,
      has_more: false,
      type: 'page_or_database',
      page_or_database: {},
    });

    const result = await issues.listIssues(host, { limit: 50 });

    expect(notionSdk.search).toHaveBeenCalledWith({
      filter: { property: 'object', value: 'page' },
      sort: { timestamp: 'last_edited_time', direction: 'descending' },
      page_size: 100,
    });
    expect(result).toEqual({
      success: true,
      data: [expect.objectContaining({ identifier: 'task-page', title: 'Implement onboarding' })],
    });
  });

  it('continues listing until enough database pages survive filtering', async () => {
    notionSdk.search
      .mockResolvedValueOnce({
        object: 'list',
        results: [
          notionPage('plain-page', 'Team notes', 'page_id'),
          notionPage('untitled-page', ''),
        ],
        next_cursor: 'next-page',
        has_more: true,
        type: 'page_or_database',
        page_or_database: {},
      })
      .mockResolvedValueOnce({
        object: 'list',
        results: [notionPage('task-page', 'Implement onboarding', 'database_id')],
        next_cursor: null,
        has_more: false,
        type: 'page_or_database',
        page_or_database: {},
      });

    const result = await issues.listIssues(host, { limit: 1 });

    expect(notionSdk.search).toHaveBeenNthCalledWith(2, {
      filter: { property: 'object', value: 'page' },
      sort: { timestamp: 'last_edited_time', direction: 'descending' },
      page_size: 100,
      start_cursor: 'next-page',
    });
    expect(result).toEqual({
      success: true,
      data: [expect.objectContaining({ identifier: 'task-page', title: 'Implement onboarding' })],
    });
  });

  it('keeps explicit search broad but filters untitled pages', async () => {
    notionSdk.search.mockResolvedValueOnce({
      object: 'list',
      results: [notionPage('plain-page', 'Team notes', 'page_id'), notionPage('untitled-page', '')],
      next_cursor: null,
      has_more: false,
      type: 'page_or_database',
      page_or_database: {},
    });

    const result = await issues.searchIssues(host, { searchTerm: 'team', limit: 20 });

    expect(notionSdk.search).toHaveBeenCalledWith({
      query: 'team',
      filter: { property: 'object', value: 'page' },
      sort: { timestamp: 'last_edited_time', direction: 'descending' },
      page_size: 20,
    });
    expect(result).toEqual({
      success: true,
      data: [expect.objectContaining({ identifier: 'plain-page', title: 'Team notes' })],
    });
  });

  it('reads every block page when getting issue context', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('task-page', 'Implement onboarding'));
    notionSdk.blocksChildrenList
      .mockResolvedValueOnce({
        object: 'list',
        results: [paragraphBlock('block-1', 'First requirement')],
        next_cursor: 'next-blocks',
        has_more: true,
        type: 'block',
        block: {},
      })
      .mockResolvedValueOnce({
        object: 'list',
        results: [paragraphBlock('block-2', 'Later requirement')],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      });

    const result = await getIssue(host, { identifier: 'task-page' });

    expect(notionSdk.blocksChildrenList).toHaveBeenNthCalledWith(1, {
      block_id: 'task-page',
      page_size: 100,
    });
    expect(notionSdk.blocksChildrenList).toHaveBeenNthCalledWith(2, {
      block_id: 'task-page',
      page_size: 100,
      start_cursor: 'next-blocks',
    });
    expect(result).toEqual({
      success: true,
      data: expect.objectContaining({
        identifier: 'task-page',
        context: 'First requirement\nLater requirement',
      }),
    });
  });

  it('skips partial blocks while formatting issue context', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('task-page', 'Implement onboarding'));
    notionSdk.blocksChildrenList.mockResolvedValueOnce({
      object: 'list',
      results: [
        { object: 'block', id: 'partial-paragraph', type: 'paragraph' },
        paragraphBlock('block-1', 'Accessible requirement'),
      ],
      next_cursor: null,
      has_more: false,
      type: 'block',
      block: {},
    });

    const result = await getIssue(host, { identifier: 'task-page' });

    expect(result).toEqual({
      success: true,
      data: expect.objectContaining({ context: 'Accessible requirement' }),
    });
  });

  it('context includes callout, toggle children and table cells', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('task-page', 'Nested content'));
    notionSdk.blocksChildrenList
      .mockResolvedValueOnce({
        object: 'list',
        results: [
          {
            object: 'block',
            id: 'callout-1',
            type: 'callout',
            has_children: false,
            callout: { rich_text: richText('Important note') },
          },
          {
            object: 'block',
            id: 'toggle-1',
            type: 'toggle',
            has_children: true,
            toggle: { rich_text: richText('More details') },
          },
          {
            object: 'block',
            id: 'table-1',
            type: 'table',
            has_children: true,
            table: { table_width: 2, has_column_header: true, has_row_header: false },
          },
        ],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      })
      .mockResolvedValueOnce({
        object: 'list',
        results: [paragraphBlock('toggle-child', 'Nested toggle text')],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      })
      .mockResolvedValueOnce({
        object: 'list',
        results: [
          {
            object: 'block',
            id: 'row-1',
            type: 'table_row',
            has_children: false,
            table_row: { cells: [richText('Cell A'), richText('Cell B')] },
          },
        ],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      });

    const result = await getIssue(host, { identifier: 'task-page' });

    expect(result).toEqual({
      success: true,
      data: expect.objectContaining({
        context: expect.stringContaining('Important note'),
      }),
    });
    expect(result.success && result.data.context).toContain('More details');
    expect(result.success && result.data.context).toContain('Nested toggle text');
    expect(result.success && result.data.context).toContain('Cell A');
  });

  it('notes omitted nested content after the context cap', async () => {
    const blocks = [
      {
        object: 'block',
        id: 'toggle-cap',
        type: 'toggle',
        has_children: true,
        toggle: { rich_text: richText('Toggle') },
      },
    ] as unknown as Parameters<typeof formatNotionContext>[0];
    const nestedBlocks = [
      paragraphBlock('nested-cap-1', 'Nested 1'),
      paragraphBlock('nested-cap-2', 'Nested 2'),
    ] as unknown as typeof blocks;
    await expect(
      formatNotionContext(blocks, {
        maxBlocks: 1,
        fetchChildren: async () => nestedBlocks,
      })
    ).resolves.toContain('Some Notion content was omitted');
  });

  it('keeps a flat page larger than the nested-content cap intact', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('large-page', 'Large page'));
    notionSdk.blocksChildrenList.mockResolvedValueOnce({
      object: 'list',
      results: Array.from({ length: 260 }, (_, index) =>
        paragraphBlock(`paragraph-${index}`, `Paragraph ${index}`)
      ),
      next_cursor: null,
      has_more: false,
      type: 'block',
      block: {},
    });

    const result = await getIssue(host, { identifier: 'large-page' });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.context).toContain('Paragraph 259');
      expect(result.data.context).not.toContain('Some Notion content was omitted');
    }
  });

  it('skips an unreadable nested block and keeps the remaining context', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('nested-page', 'Nested page'));
    notionSdk.blocksChildrenList
      .mockResolvedValueOnce({
        object: 'list',
        results: [
          {
            object: 'block',
            id: 'synced-1',
            type: 'toggle',
            has_children: true,
            toggle: { rich_text: richText('Synced content') },
          },
          paragraphBlock('after-1', 'Content after synced block'),
        ],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      })
      .mockRejectedValueOnce(new Error('Not found'));

    const result = await getIssue(host, { identifier: 'nested-page' });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.context).toContain('Synced content');
      expect(result.data.context).toContain('Content after synced block');
      expect(result.data.context).toContain('could not be read');
    }
  });

  it('does not descend into child pages or child databases', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('parent-page', 'Parent page'));
    notionSdk.blocksChildrenList.mockResolvedValueOnce({
      object: 'list',
      results: [
        {
          object: 'block',
          id: 'child-page-1',
          type: 'child_page',
          has_children: true,
          child_page: { title: 'Sub page' },
        },
        {
          object: 'block',
          id: 'child-db-1',
          type: 'child_database',
          has_children: true,
          child_database: { title: 'Sub database' },
        },
      ],
      next_cursor: null,
      has_more: false,
      type: 'block',
      block: {},
    });

    const result = await getIssue(host, { identifier: 'parent-page' });

    expect(result.success).toBe(true);
    expect(notionSdk.blocksChildrenList).toHaveBeenCalledTimes(1);
    if (result.success) {
      expect(result.data.context).toContain('Child page: Sub page');
      expect(result.data.context).toContain('Child database: Sub database');
      expect(result.data.context).not.toContain('secret child content');
    }
  });

  it('stops nested reads once the nested cap is reached', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('many-toggles', 'Many toggles'));
    notionSdk.blocksChildrenList.mockImplementation(async ({ block_id }: { block_id: string }) => {
      if (block_id === 'many-toggles') {
        return {
          object: 'list',
          results: Array.from({ length: 100 }, (_, index) => ({
            object: 'block',
            id: `toggle-${index}`,
            type: 'toggle',
            has_children: true,
            toggle: { rich_text: richText(`Toggle ${index}`) },
          })),
          next_cursor: null,
          has_more: false,
          type: 'block',
          block: {},
        };
      }
      return {
        object: 'list',
        results: [paragraphBlock(`${block_id}-child`, `Child ${block_id}`)],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      };
    });

    const result = await getIssue(host, { identifier: 'many-toggles' });

    expect(result.success).toBe(true);
    expect(notionSdk.blocksChildrenList.mock.calls.length).toBeLessThan(100);
    if (result.success) expect(result.data.context).toContain('Some Notion content was omitted');
  });

  it('keeps top-level text after the nested cap is reached', async () => {
    const blocks = [
      {
        object: 'block',
        id: 'table-before-limit',
        type: 'table',
        has_children: true,
        table: { table_width: 1, has_column_header: false, has_row_header: false },
      },
      {
        object: 'block',
        id: 'toggle-after-limit',
        type: 'toggle',
        has_children: true,
        toggle: { rich_text: richText('Toggle after limit') },
      },
      paragraphBlock('paragraph-after-limit', 'Plain text after limit'),
    ] as unknown as Parameters<typeof formatNotionContext>[0];

    const context = await formatNotionContext(blocks, {
      maxBlocks: 1,
      fetchChildren: async () =>
        [paragraphBlock('nested-row', 'Nested row')] as unknown as Parameters<
          typeof formatNotionContext
        >[0],
    });

    expect(context).toContain('Toggle after limit');
    expect(context).toContain('Plain text after limit');
  });

  it('keeps all plain paragraphs after a large nested table', async () => {
    const blocks = [
      {
        object: 'block',
        id: 'table-before-paragraphs',
        type: 'table',
        has_children: true,
        table: { table_width: 1, has_column_header: false, has_row_header: false },
      },
      {
        object: 'block',
        id: 'toggle-before-paragraphs',
        type: 'toggle',
        has_children: true,
        toggle: { rich_text: richText('Toggle before paragraphs') },
      },
      ...Array.from({ length: 100 }, (_, index) =>
        paragraphBlock(`paragraph-after-table-${index}`, `Paragraph after table ${index}`)
      ),
    ] as unknown as Parameters<typeof formatNotionContext>[0];

    const context = await formatNotionContext(blocks, {
      fetchChildren: async (blockId) =>
        (blockId === 'table-before-paragraphs'
          ? Array.from({ length: 60 }, (_, index) =>
              paragraphBlock(`table-row-${index}`, `Table row ${index}`)
            )
          : [paragraphBlock('toggle-child', 'Toggle child')]) as unknown as Parameters<
          typeof formatNotionContext
        >[0],
    });

    expect(context).toContain('Table row 49');
    expect(context).toContain('Toggle before paragraphs');
    expect(context).toContain('Paragraph after table 99');
  });

  it('keeps trailing text after nested bullets reach the cap', async () => {
    const blocks = [
      ...Array.from({ length: 60 }, (_, index) => ({
        object: 'block',
        id: `bullet-${index}`,
        type: 'bulleted_list_item',
        has_children: true,
        bulleted_list_item: { rich_text: richText(`Bullet ${index}`) },
      })),
      paragraphBlock('paragraph-after-bullets', 'Paragraph after bullets'),
    ] as unknown as Parameters<typeof formatNotionContext>[0];

    const context = await formatNotionContext(blocks, {
      fetchChildren: async () =>
        [paragraphBlock('bullet-child', 'Bullet child')] as unknown as Parameters<
          typeof formatNotionContext
        >[0],
    });

    expect(context).toContain('- Bullet 59');
    expect(context).toContain('Paragraph after bullets');
  });

  it('stops paging nested blocks at the nested cap', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('large-table', 'Large table'));
    notionSdk.blocksChildrenList.mockImplementation(
      async ({ block_id, start_cursor }: { block_id: string; start_cursor?: string }) => {
        if (block_id === 'large-table') {
          return {
            object: 'list',
            results: [
              {
                object: 'block',
                id: 'table-1',
                type: 'table',
                has_children: true,
                table: { table_width: 1, has_column_header: false, has_row_header: false },
              },
            ],
            next_cursor: null,
            has_more: false,
            type: 'block',
            block: {},
          };
        }

        const page = Number(start_cursor ?? '0');
        return {
          object: 'list',
          results: Array.from({ length: 100 }, (_, index) => ({
            object: 'block',
            id: `row-${page}-${index}`,
            type: 'table_row',
            has_children: false,
            table_row: { cells: [richText(`Row ${page}-${index}`)] },
          })),
          next_cursor: page < 49 ? String(page + 1) : null,
          has_more: page < 49,
          type: 'block',
          block: {},
        };
      }
    );

    const result = await getIssue(host, { identifier: 'large-table' });

    expect(result.success).toBe(true);
    expect(notionSdk.blocksChildrenList).toHaveBeenCalledTimes(2);
    if (result.success) {
      expect(result.data.context).toContain('Some Notion content was omitted');
    }
  });

  it('does not note omission when nested content exactly reaches the cap', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('exact-table', 'Exact table'));
    notionSdk.blocksChildrenList
      .mockResolvedValueOnce({
        object: 'list',
        results: [
          {
            object: 'block',
            id: 'exact-table-block',
            type: 'table',
            has_children: true,
            table: { table_width: 1, has_column_header: false, has_row_header: false },
          },
        ],
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      })
      .mockResolvedValueOnce({
        object: 'list',
        results: Array.from({ length: 50 }, (_, index) => ({
          object: 'block',
          id: `exact-row-${index}`,
          type: 'table_row',
          has_children: false,
          table_row: { cells: [richText(`Exact row ${index}`)] },
        })),
        next_cursor: null,
        has_more: false,
        type: 'block',
        block: {},
      });

    const result = await getIssue(host, { identifier: 'exact-table' });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.context).toContain('Exact row 49');
      expect(result.data.context).not.toContain('Some Notion content was omitted');
    }
  });

  it('counts failed nested reads against the nested cap', async () => {
    notionSdk.pagesRetrieve.mockResolvedValueOnce(notionPage('failed-toggles', 'Failed toggles'));
    notionSdk.blocksChildrenList.mockImplementation(async ({ block_id }: { block_id: string }) => {
      if (block_id === 'failed-toggles') {
        return {
          object: 'list',
          results: Array.from({ length: 300 }, (_, index) => ({
            object: 'block',
            id: `failed-toggle-${index}`,
            type: 'toggle',
            has_children: true,
            toggle: { rich_text: richText(`Toggle ${index}`) },
          })),
          next_cursor: null,
          has_more: false,
          type: 'block',
          block: {},
        };
      }
      throw new Error('rate limited');
    });

    const result = await getIssue(host, { identifier: 'failed-toggles' });

    expect(result.success).toBe(true);
    expect(notionSdk.blocksChildrenList).toHaveBeenCalledTimes(51);
    if (result.success) expect(result.data.context).toContain('could not be read');
  });
});
