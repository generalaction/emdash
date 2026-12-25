import type { JiraIssue } from '../../../integrations/impl/jira/types';
import type { IssueData } from '../../types';

type AdfNode = {
  type?: string;
  text?: string;
  attrs?: { text?: string; url?: string; shortName?: string };
  content?: AdfNode[];
};

/** Blocks that hold inline nodes; every other container holds blocks, one per line. */
const INLINE_CONTAINERS = [
  'paragraph',
  'heading',
  'codeBlock',
  'taskItem',
  'decisionItem',
  'caption',
];

export function toIssueData(issue: JiraIssue, siteUrl: string): IssueData {
  const base = siteUrl.replace(/\/$/, '');
  const assigneeName =
    issue.fields.assignee?.displayName?.trim() || issue.fields.assignee?.name?.trim();

  return {
    identifier: issue.key,
    title: String(issue.fields.summary || ''),
    url: `${base}/browse/${issue.key}`,
    description: issue.fields.description ? flattenAdf(issue.fields.description) : undefined,
    status: issue.fields.status?.name ?? undefined,
    assignees: assigneeName ? [assigneeName] : undefined,
    project: issue.fields.project?.name ?? undefined,
    updatedAt: issue.fields.updated ?? undefined,
  };
}

function flattenAdf(node: AdfNode | string | null | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';

  if (Array.isArray(node.content)) {
    const parts = node.content.map((item) => flattenAdf(item));
    return parts.join(INLINE_CONTAINERS.includes(node.type ?? '') ? '' : '\n');
  }

  // Mentions, statuses, emoji and link cards keep what they show in their attributes.
  return node.attrs?.text || node.attrs?.url || node.attrs?.shortName || '';
}
