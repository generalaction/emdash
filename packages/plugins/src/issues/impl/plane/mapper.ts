import { htmlToText } from '@emdash/shared/util';
import type { Project, User, WorkItem, WorkItemSearchItem } from '@makeplane/plane-node-sdk';
import {
  PLANE_CLOUD_API_BASE_URL,
  type PlaneCredentials,
  type PlaneWorkItemDetail,
} from '../../../integrations/impl/plane/types';
import type { IssueData, IssueDetail } from '../../types';

/**
 * Listed work items reference state and assignees as bare UUIDs, so only
 * fields that are human-readable without expansion are mapped.
 */
export function toIssueData(
  item: WorkItem,
  credentials: PlaneCredentials,
  project: Project
): IssueData {
  const { identifier, browseable } = toIdentifier(project.identifier, item.sequence_id, item.id);

  return {
    ...toBaseIssueData(identifier, browseable, item, credentials),
    project: project.name ?? project.identifier,
  };
}

export function toSearchIssueData(
  item: WorkItemSearchItem,
  credentials: PlaneCredentials
): IssueData {
  const { identifier, browseable } = toIdentifier(
    item.project__identifier,
    item.sequence_id,
    item.id
  );

  return {
    identifier,
    title: item.name,
    url: browseable ? buildWorkItemUrl(credentials, identifier) : undefined,
    project: item.project__identifier,
  };
}

export function toIssueDetail(
  item: PlaneWorkItemDetail,
  credentials: PlaneCredentials,
  context: string | undefined
): IssueDetail {
  const { identifier, browseable } = toIdentifier(
    item.project.identifier,
    item.sequence_id,
    item.id
  );

  return {
    ...toBaseIssueData(identifier, browseable, item, credentials),
    status: item.state.name || item.state.group,
    assignees: toAssigneeNames(item.assignees),
    project: item.project.name ?? item.project.identifier,
    context,
  };
}

type BaseWorkItemFields = Pick<
  WorkItem,
  'name' | 'description_stripped' | 'description_html' | 'updated_at' | 'created_at'
>;

export function planeDescription(
  item: Pick<WorkItem, 'description_stripped' | 'description_html'>
): string | undefined {
  return item.description_stripped?.trim() || stripHtml(item.description_html) || undefined;
}

function toBaseIssueData(
  identifier: string,
  browseable: boolean,
  item: BaseWorkItemFields,
  credentials: PlaneCredentials
): IssueData {
  return {
    identifier,
    title: item.name ?? identifier,
    url: browseable ? buildWorkItemUrl(credentials, identifier) : undefined,
    description: planeDescription(item),
    updatedAt: formatPlaneDate(item.updated_at ?? item.created_at),
  };
}

function toAssigneeNames(assignees: User[]): string[] | undefined {
  const names = assignees
    .map(
      (assignee) =>
        assignee.display_name?.trim() ||
        [assignee.first_name?.trim(), assignee.last_name?.trim()].filter(Boolean).join(' ') ||
        assignee.email?.trim()
    )
    .filter((name): name is string => Boolean(name));

  return names.length ? names : undefined;
}

function toIdentifier(
  projectIdentifier: string | undefined,
  sequenceId: number | string | undefined,
  fallback: string
): { identifier: string; browseable: boolean } {
  const sequence = sequenceId == null ? undefined : String(sequenceId);
  if (projectIdentifier && sequence) {
    return { identifier: `${projectIdentifier}-${sequence}`, browseable: true };
  }
  return { identifier: sequence ?? fallback, browseable: false };
}

export function stripHtml(value: string | null | undefined): string | null {
  if (!value) return null;
  return htmlToText(value).replace(/\s+/g, ' ').trim() || null;
}

function buildWorkItemUrl(credentials: PlaneCredentials, identifier: string): string {
  const apiBase = new URL(credentials.apiBaseUrl);
  const basePath = apiBase.pathname.replace(/\/+$/, '');
  const normalizedApiBase = `${apiBase.protocol}//${apiBase.host}${basePath}`;
  const browserBase =
    normalizedApiBase === PLANE_CLOUD_API_BASE_URL ? 'https://app.plane.so' : normalizedApiBase;

  return `${browserBase}/${encodeURIComponent(credentials.workspaceSlug)}/browse/${encodeURIComponent(identifier)}`;
}

/** The SDK types timestamps as Date but does not revive them from JSON. */
function formatPlaneDate(value: Date | string | undefined): string | undefined {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}
