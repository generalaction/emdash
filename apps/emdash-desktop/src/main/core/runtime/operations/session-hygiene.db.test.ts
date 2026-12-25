import { openFixture } from '@tooling/utils/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sweepSessionHygiene } from './session-hygiene';

describe('sweepSessionHygiene', () => {
  let fixture: Awaited<ReturnType<typeof openFixture>>;

  beforeEach(async () => {
    fixture = await openFixture('empty');
  });
  afterEach(() => fixture.close());

  it('keeps an intent for a conversation created during the sweep', async () => {
    fixture.sqlite.exec(`
      INSERT INTO projects (id, name) VALUES ('project-old', 'Old');
      INSERT INTO tasks (id, project_id, name, status, deleted_at)
        VALUES ('task-old', 'project-old', 'Old', 'in_progress', CURRENT_TIMESTAMP);
      INSERT INTO conversations (id, title, project_id, task_id, type)
        VALUES ('conversation-old', 'Old', 'project-old', 'task-old', 'acp');
    `);

    const remove = vi.fn(async () => ({ success: true as const, data: undefined }));
    const stores = {
      acp: {
        list: async () => ({
          success: true as const,
          data: [{ conversationId: 'conversation-new' }],
        }),
        remove,
      },
      tuiAgents: {
        list: async () => ({
          success: true as const,
          data: [{ conversationId: 'conversation-new' }],
        }),
        remove,
      },
    };

    await sweepSessionHygiene(fixture.db, {
      agentStatus: {
        resetToIdle: async () => {
          fixture.sqlite.exec(`
            INSERT INTO projects (id, name) VALUES ('project-new', 'New');
            INSERT INTO tasks (id, project_id, name, status)
              VALUES ('task-new', 'project-new', 'New', 'in_progress');
            INSERT INTO conversations (id, title, project_id, task_id, type)
              VALUES ('conversation-new', 'New', 'project-new', 'task-new', 'acp');
          `);
        },
      },
      createSessionIntentStores: () => stores as never,
      logger: { warn: vi.fn() },
    });

    expect(remove).not.toHaveBeenCalled();
  });
});
