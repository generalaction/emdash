import { makeAutoObservable } from 'mobx';
import {
  formatCommentsForAgent,
  getDraftCommentTargetKey,
  getDraftCommentTargetPath,
  type DraftCommentTarget,
} from '@core/primitives/line-comments/api';

export const MAX_COMMENTS_PER_TASK = 200;

export type DraftComment = {
  id: string;
  taskId: string;
  filePath: string;
  target: DraftCommentTarget;
  targetKey: string;
  lineNumber: number;
  lineContent?: string | null;
  content: string;
  createdAt: string;
  updatedAt: string;
};

type CreateDraftCommentInput = {
  target: DraftCommentTarget;
  lineNumber: number;
  lineContent?: string | null;
  content: string;
};

function byCreatedAtThenLine(a: DraftComment, b: DraftComment): number {
  const byCreatedAt = a.createdAt.localeCompare(b.createdAt);
  if (byCreatedAt !== 0) return byCreatedAt;
  return a.lineNumber - b.lineNumber;
}

export class DraftCommentsStore {
  readonly commentsById = new Map<string, DraftComment>();

  constructor(readonly taskId: string) {
    makeAutoObservable(this, { getCommentsForTarget: false }, { autoBind: true });
  }

  get comments(): DraftComment[] {
    return Array.from(this.commentsById.values()).sort(byCreatedAtThenLine);
  }

  get count(): number {
    return this.commentsById.size;
  }

  get formattedForAgent(): string {
    return formatCommentsForAgent(this.comments, { includeIntro: false });
  }

  getCommentsForTarget(targetKey: string): DraftComment[] {
    const matches: DraftComment[] = [];
    for (const comment of this.commentsById.values()) {
      if (comment.targetKey === targetKey) matches.push(comment);
    }
    return matches.sort(
      (a, b) => a.lineNumber - b.lineNumber || a.createdAt.localeCompare(b.createdAt)
    );
  }

  /** Adds a comment and returns its id, or null when the task is at its comment limit. */
  addComment(input: CreateDraftCommentInput): string | null {
    if (this.commentsById.size >= MAX_COMMENTS_PER_TASK) return null;

    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const filePath = getDraftCommentTargetPath(input.target);
    const targetKey = getDraftCommentTargetKey(input.target);

    this.commentsById.set(id, {
      id,
      taskId: this.taskId,
      filePath,
      target: input.target,
      targetKey,
      lineNumber: input.lineNumber,
      lineContent: input.lineContent ?? null,
      content: input.content,
      createdAt: now,
      updatedAt: now,
    });

    return id;
  }

  updateComment(id: string, content: string): boolean {
    const existing = this.commentsById.get(id);
    if (!existing) return false;

    this.commentsById.set(id, {
      ...existing,
      content,
      updatedAt: new Date().toISOString(),
    });

    return true;
  }

  deleteComment(id: string): boolean {
    return this.commentsById.delete(id);
  }

  /** Removes sent comments, keeping any edited since the snapshot was taken. */
  deleteSent(sent: readonly DraftComment[]): void {
    for (const comment of sent) {
      if (this.commentsById.get(comment.id)?.content === comment.content) {
        this.commentsById.delete(comment.id);
      }
    }
  }

  consumeAll(): string {
    const formatted = this.formattedForAgent;
    this.clear();
    return formatted;
  }

  clear(): void {
    this.commentsById.clear();
  }

  dispose(): void {
    this.clear();
  }
}
