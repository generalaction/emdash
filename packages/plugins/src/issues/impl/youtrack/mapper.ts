import z from 'zod';
import type { IssueData, IssueDetail } from '../../types';
import type { YouTrackIssueSummaryNode } from './queries';

const userValueSchema = z.object({
  name: z.string().nullable().optional(),
  fullName: z.string().nullable().optional(),
  login: z.string().nullable().optional(),
});

export function toIssueData(issue: YouTrackIssueSummaryNode, instanceUrl: string): IssueData {
  const state = issue.customFields.find((field) => field.$type === 'StateIssueCustomField');
  const assignee = issue.customFields.find(
    (field) =>
      field.name.toLowerCase() === 'assignee' &&
      (field.$type === 'SingleUserIssueCustomField' || field.$type === 'MultiUserIssueCustomField')
  );
  const status = state
    ? z.object({ name: z.string() }).nullable().optional().parse(state.value)?.name
    : undefined;
  const users = !assignee
    ? []
    : assignee.$type === 'MultiUserIssueCustomField'
      ? (z.array(userValueSchema).nullable().optional().parse(assignee.value) ?? [])
      : [userValueSchema.nullable().optional().parse(assignee.value)];
  const assignees = users
    .map((user) => user?.fullName?.trim() || user?.name?.trim() || user?.login?.trim())
    .filter((name): name is string => !!name);
  const baseUrl = instanceUrl.replace(/\/+$/, '');
  return {
    identifier: issue.idReadable,
    title: issue.summary,
    url: `${baseUrl}/issue/${encodeURIComponent(issue.idReadable)}`,
    description: issue.description ?? undefined,
    updatedAt: new Date(issue.updated).toISOString(),
    project: issue.project?.name,
    status,
    assignees: assignees.length ? assignees : undefined,
  };
}

export function toIssueDetail(
  issue: YouTrackIssueSummaryNode,
  instanceUrl: string,
  context: string | undefined
): IssueDetail {
  return { ...toIssueData(issue, instanceUrl), context };
}
