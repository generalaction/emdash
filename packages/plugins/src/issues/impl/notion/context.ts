import type { BlockObjectResponse, PartialBlockObjectResponse } from '@notionhq/client';
import { richTextPlainText } from './mapper';

type NotionBlock = BlockObjectResponse | PartialBlockObjectResponse;

type ContextOptions = {
  fetchChildren?: (blockId: string, maxBlocks?: number) => Promise<NotionBlock[]>;
  maxDepth?: number;
  maxBlocks?: number;
};

type RenderState = {
  nestedCount: number;
  omitted: boolean;
  seen: Set<string>;
};

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_BLOCKS = 50;
const OMISSION_NOTE = '[Some Notion content was omitted because the context limit was reached.]';
const NESTED_READ_NOTE = '[Some nested Notion content could not be read.]';

export async function formatNotionContext(
  blocks: NotionBlock[],
  options: ContextOptions = {}
): Promise<string | undefined> {
  const state: RenderState = { nestedCount: 0, omitted: false, seen: new Set() };
  const lines = await renderBlocks(blocks, 0, state, {
    fetchChildren: options.fetchChildren,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxBlocks: options.maxBlocks ?? DEFAULT_MAX_BLOCKS,
  });

  if (state.omitted) lines.push(OMISSION_NOTE);
  return lines.length ? lines.join('\n') : undefined;
}

async function renderBlocks(
  blocks: NotionBlock[],
  depth: number,
  state: RenderState,
  options: Required<Pick<ContextOptions, 'maxDepth' | 'maxBlocks'>> &
    Pick<ContextOptions, 'fetchChildren'>,
  nested = false
): Promise<string[]> {
  const lines: string[] = [];

  for (const block of blocks) {
    if (nested && state.nestedCount >= options.maxBlocks) {
      state.omitted = true;
      break;
    }
    if (nested) state.nestedCount += 1;

    const id = 'id' in block && typeof block.id === 'string' ? block.id : undefined;
    if (id) {
      if (state.seen.has(id)) continue;
      state.seen.add(id);
    }

    const line = blockToMarkdown(block);
    if (line?.trim()) lines.push(...line.split('\n'));

    if (!canDescend(block) || !options.fetchChildren) continue;
    if (depth >= options.maxDepth) {
      state.omitted = true;
      continue;
    }

    if (state.nestedCount >= options.maxBlocks) {
      state.omitted = true;
      continue;
    }

    if (!id) {
      state.omitted = true;
      continue;
    }

    let children: NotionBlock[];
    try {
      children = await options.fetchChildren(id, options.maxBlocks - state.nestedCount);
    } catch {
      state.nestedCount += 1;
      lines.push(NESTED_READ_NOTE);
      continue;
    }
    const childLines = await renderBlocks(children, depth + 1, state, options, true);
    lines.push(...childLines.map((childLine) => `  ${childLine}`));
  }

  return lines;
}

function blockToMarkdown(block: NotionBlock): string | undefined {
  if (!('type' in block)) return undefined;

  switch (block.type) {
    case 'paragraph':
      return richTextPlainText('paragraph' in block ? block.paragraph?.rich_text : undefined);
    case 'heading_1':
      return heading(
        '#',
        richTextPlainText('heading_1' in block ? block.heading_1?.rich_text : undefined)
      );
    case 'heading_2':
      return heading(
        '##',
        richTextPlainText('heading_2' in block ? block.heading_2?.rich_text : undefined)
      );
    case 'heading_3':
      return heading(
        '###',
        richTextPlainText('heading_3' in block ? block.heading_3?.rich_text : undefined)
      );
    case 'heading_4':
      return heading(
        '####',
        richTextPlainText('heading_4' in block ? block.heading_4?.rich_text : undefined)
      );
    case 'bulleted_list_item':
      return listItem(
        '-',
        richTextPlainText(
          'bulleted_list_item' in block ? block.bulleted_list_item?.rich_text : undefined
        )
      );
    case 'numbered_list_item':
      return listItem(
        '1.',
        richTextPlainText(
          'numbered_list_item' in block ? block.numbered_list_item?.rich_text : undefined
        )
      );
    case 'to_do':
      if (!('to_do' in block)) return undefined;
      return listItem(
        `[${block.to_do?.checked ? 'x' : ' '}]`,
        richTextPlainText(block.to_do?.rich_text)
      );
    case 'quote':
      return quote(richTextPlainText('quote' in block ? block.quote?.rich_text : undefined));
    case 'callout':
      return quote(richTextPlainText('callout' in block ? block.callout?.rich_text : undefined));
    case 'toggle':
      return toggle(richTextPlainText('toggle' in block ? block.toggle?.rich_text : undefined));
    case 'code':
      if (!('code' in block)) return undefined;
      return codeBlock(block.code?.language ?? '', richTextPlainText(block.code?.rich_text));
    case 'table_row':
      if (!('table_row' in block)) return undefined;
      return tableRow(block.table_row?.cells);
    case 'child_page':
      return 'child_page' in block && block.child_page?.title
        ? `Child page: ${block.child_page.title}`
        : undefined;
    case 'child_database':
      return 'child_database' in block && block.child_database?.title
        ? `Child database: ${block.child_database.title}`
        : undefined;
    default:
      return undefined;
  }
}

function hasChildren(block: NotionBlock): boolean {
  return 'has_children' in block && block.has_children === true;
}

function canDescend(block: NotionBlock): boolean {
  if (!hasChildren(block)) return false;
  if (!('type' in block)) return false;
  return block.type !== 'child_page' && block.type !== 'child_database';
}

function heading(prefix: string, text: string): string | undefined {
  return text ? `${prefix} ${text}` : undefined;
}

function listItem(prefix: string, text: string): string | undefined {
  return text ? `${prefix} ${text}` : undefined;
}

function quote(text: string): string | undefined {
  return text ? `> ${text}` : undefined;
}

function toggle(text: string): string | undefined {
  return text ? `> ${text}` : undefined;
}

function tableRow(cells: unknown): string | undefined {
  if (!Array.isArray(cells)) return undefined;
  const values = cells.map((cell) => (Array.isArray(cell) ? richTextPlainText(cell) : ''));
  return `| ${values.join(' | ')} |`;
}

function codeBlock(language: string, text: string): string | undefined {
  return text ? `\`\`\`${language}\n${text}\n\`\`\`` : undefined;
}
