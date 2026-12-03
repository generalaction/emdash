// Model-based property for the entity search index kept by SearchService: after any sequence
// of entity events, the index holds exactly one current row per live entity. Each event is a
// command that updates a small model and checks the index against it right after it runs.
//
// Guards:
// - 600fa83e76 (#3236, the event-upsert part) repeated creates and renames left duplicate and
//   stale search rows; the backfill/rebuild statement it also changed is not exercised here
// - e2206bb219 (#3236) deleting a project left its tasks' and conversations' rows searchable
import { openFixture } from '@tooling/utils/db';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { conversationEvents } from '@core/features/conversations/api/node/conversation-events';
import { projectEvents } from '@core/features/projects/api/node/project-events';
import type { TaskLifecycleHooks } from '@core/features/tasks/api/node/task-service';
import { HookCore } from '@core/primitives/hooks/api/hookable';
import type { Project } from '@core/primitives/projects/api';
import type { Task } from '@core/primitives/tasks/api';
import { createSearchService } from './search-service';

type Kind = 'project' | 'task' | 'conversation';
type Row = {
  kind: Kind;
  id: string;
  projectId: string | null;
  taskId: string | null;
  title: string;
};

// A small shared id pool, so the same id is reused across kinds and operations.
const ids = fc.constantFrom('a', 'b', 'c');
const titles = fc.constantFrom('Alpha', 'Beta', 'Gamma');

type Op =
  | { type: 'project:created' | 'project:renamed'; id: string; title: string }
  | { type: 'project:deleted'; id: string }
  | { type: 'task:created' | 'task:updated'; id: string; projectId: string; title: string }
  | { type: 'task:deleted' | 'task:archived'; id: string; projectId: string }
  | {
      type: 'conversation:created' | 'conversation:renamed';
      id: string;
      projectId: string;
      taskId: string;
      title: string;
    }
  | { type: 'conversation:deleted'; id: string };

const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    type: fc.constantFrom('project:created' as const, 'project:renamed' as const),
    id: ids,
    title: titles,
  }),
  fc.record({ type: fc.constant('project:deleted' as const), id: ids }),
  fc.record({
    type: fc.constantFrom('task:created' as const, 'task:updated' as const),
    id: ids,
    projectId: ids,
    title: titles,
  }),
  fc.record({
    type: fc.constantFrom('task:deleted' as const, 'task:archived' as const),
    id: ids,
    projectId: ids,
  }),
  fc.record({
    type: fc.constantFrom('conversation:created' as const, 'conversation:renamed' as const),
    id: ids,
    projectId: ids,
    taskId: ids,
    title: titles,
  }),
  fc.record({ type: fc.constant('conversation:deleted' as const), id: ids })
);

const key = (kind: Kind, id: string) => `${kind}:${id}`;

/** The model: one row per live entity, keyed by kind and id. */
type Model = Map<string, Row>;

/** Applies one event to the model: what the index should hold afterwards. */
function applyToModel(rows: Model, o: Op): void {
  switch (o.type) {
    case 'project:created':
      rows.set(key('project', o.id), {
        kind: 'project',
        id: o.id,
        projectId: null,
        taskId: null,
        title: o.title,
      });
      break;
    case 'project:renamed': {
      const row = rows.get(key('project', o.id));
      if (row) row.title = o.title;
      break;
    }
    case 'project:deleted':
      for (const [k, row] of rows) {
        if ((row.kind === 'project' && row.id === o.id) || row.projectId === o.id) rows.delete(k);
      }
      break;
    case 'task:created':
    case 'task:updated':
      rows.set(key('task', o.id), {
        kind: 'task',
        id: o.id,
        projectId: o.projectId,
        taskId: null,
        title: o.title,
      });
      break;
    case 'task:deleted':
    case 'task:archived':
      rows.delete(key('task', o.id));
      break;
    case 'conversation:created':
    case 'conversation:renamed':
      rows.set(key('conversation', o.id), {
        kind: 'conversation',
        id: o.id,
        projectId: o.projectId,
        taskId: o.taskId,
        title: o.title,
      });
      break;
    case 'conversation:deleted':
      rows.delete(key('conversation', o.id));
      break;
  }
}

function sortRows(rows: Row[]): Row[] {
  return rows.sort((x, y) => key(x.kind, x.id).localeCompare(key(y.kind, y.id)));
}

describe('search index (property)', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;
  const taskEvents = new HookCore<TaskLifecycleHooks>((name, error) => {
    throw new Error(`${name}: ${String(error)}`);
  });
  const off: (() => void)[] = [];

  beforeAll(async () => {
    fixture = await openFixture('empty');
    const service = createSearchService({
      db: fixture.db,
      sqlite: fixture.sqlite,
      tasks: taskEvents,
      acquireWorkspaceRuntime: async () => null,
      searchFileSearchRoot: async () => [],
      getSearchExclusions: async () => [],
    });
    const projectOn = projectEvents.on.bind(projectEvents);
    const conversationOn = conversationEvents.on.bind(conversationEvents);
    projectEvents.on = ((name, handler) => {
      const unsubscribe = projectOn(name, handler);
      off.push(unsubscribe);
      return unsubscribe;
    }) as typeof projectEvents.on;
    conversationEvents.on = ((name, handler) => {
      const unsubscribe = conversationOn(name, handler);
      off.push(unsubscribe);
      return unsubscribe;
    }) as typeof conversationEvents.on;
    try {
      service.initialize();
    } finally {
      projectEvents.on = projectOn;
      conversationEvents.on = conversationOn;
    }
  });

  afterAll(() => {
    for (const unsubscribe of off) unsubscribe();
    fixture?.close();
  });

  function apply(o: Op): void {
    switch (o.type) {
      case 'project:created': {
        const project: Project = {
          type: 'local',
          id: o.id,
          name: o.title,
          path: `/repo/${o.id}`,
          baseRef: null,
          repositoryWorkspaceId: null,
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
        };
        projectEvents._emit('project:created', project);
        break;
      }
      case 'project:renamed':
        projectEvents._emit('project:renamed', o.id, o.title);
        break;
      case 'project:deleted':
        projectEvents._emit('project:deleted', o.id);
        break;
      case 'task:created':
      case 'task:updated': {
        const task: Task = {
          id: o.id,
          projectId: o.projectId,
          name: o.title,
          status: 'in_progress',
          createdAt: '2026-01-01',
          updatedAt: '2026-01-01',
          statusChangedAt: '2026-01-01',
          isPinned: false,
          prs: [],
          conversations: {},
          type: 'task',
        };
        if (o.type === 'task:updated') taskEvents.callHookSync('task:updated', task);
        else
          taskEvents.callHookSync('task:created', task, {
            id: task.id,
            projectId: task.projectId,
            taskConfig: { version: '1', name: task.name },
            workspaceConfig: {
              version: '2',
              git: { kind: 'use-branch', branchName: 'main' },
              workspace: { kind: 'new-worktree' },
            },
          });
        break;
      }
      case 'task:deleted':
      case 'task:archived':
        taskEvents.callHookSync(o.type, o.id, o.projectId);
        break;
      case 'conversation:created':
        conversationEvents._emit('conversation:created', {
          id: o.id,
          projectId: o.projectId,
          taskId: o.taskId,
          providerId: 'claude',
          title: o.title,
          lastInteractedAt: null,
          isInitialConversation: false,
        });
        break;
      case 'conversation:renamed':
        conversationEvents._emit('conversation:renamed', o.id, o.projectId, o.taskId, o.title);
        break;
      case 'conversation:deleted':
        conversationEvents._emit('conversation:deleted', o.id);
        break;
    }
  }

  function indexRows(): Row[] {
    const rows = fixture.sqlite
      .prepare(`SELECT item_type, item_id, project_id, task_id, title FROM search_index`)
      .all() as {
      item_type: Kind;
      item_id: string;
      project_id: string | null;
      task_id: string | null;
      title: string;
    }[];
    return sortRows(
      rows.map((row) => ({
        kind: row.item_type,
        id: row.item_id,
        projectId: row.project_id,
        taskId: row.task_id,
        title: row.title,
      }))
    );
  }

  /** One entity event: applied to the model and emitted to the service, then the rows compared. */
  class EventCommand implements fc.Command<Model, void> {
    constructor(readonly op: Op) {}
    check(): boolean {
      return true;
    }
    run(model: Model): void {
      applyToModel(model, this.op);
      apply(this.op);
      expect(indexRows(), `index after ${this.toString()}`).toEqual(sortRows([...model.values()]));
    }
    toString(): string {
      return JSON.stringify(this.op);
    }
  }

  // Real SQLite per run: about 1 ms a run, so it scales with FC_NUM_RUNS.
  const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
  it(
    'for every sequence of entity events, the index holds exactly one current row per live entity after each event',
    () => {
      fc.assert(
        fc.property(
          fc.commands([op.map((o) => new EventCommand(o))], { maxCommands: 25 }),
          (cmds) => {
            fixture.sqlite.exec('DELETE FROM search_index');
            fc.modelRun(() => ({ model: new Map<string, Row>(), real: undefined }), cmds);
          }
        ),
        { interruptAfterTimeLimit: Math.floor(timeout * 0.8), markInterruptAsFailure: true }
      );
    },
    timeout
  );
});
