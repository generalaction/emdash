import { htmlToText } from '@emdash/shared/util';
import type { Post } from 'featurebase-node/resources/feedback/posts/posts';
import type { IssueData } from '../../types';

export function toIssueData(post: Post): IssueData {
  const tags = post.tags.map((tag) => tag.name);

  return {
    identifier: post.slug,
    title: post.title,
    url: post.postUrl,
    description: htmlContentToText(post.content),
    status: post.status.name,
    project: tags.length > 0 ? tags.join(', ') : undefined,
    updatedAt: post.updatedAt,
  };
}

function htmlContentToText(value: string): string | undefined {
  if (!value) return undefined;
  return htmlToText(value).trim() || undefined;
}
