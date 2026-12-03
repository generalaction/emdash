/**
 * Law: across any sequence of opening a task, opening and closing conversation tabs, and
 * reopening the task, the reopened focused pane shows exactly the persisted tabs; a task with no
 * persisted layout opens exactly one tab, for its initial conversation, once the conversation
 * list has loaded (none when it has no initial conversation).
 *
 * Every persisted layout here keeps at least one tab; the restored-empty case is
 * task-composition-pane-seed.counterexample.test.ts.
 *
 * Guards afe667a6ea (#1986): a new task opened with no conversation tab because the initial
 * conversation was not yet in the store when the default tab was chosen (today: the tab is chosen
 * after the conversation list has loaded).
 */
import fc from 'fast-check';
import { describe, it } from 'vitest';
import { paneSeedScenarioArb, runPaneSeedScenario } from './testing/pane-seed-fixture';

describe('TaskComposition pane seeding (property)', () => {
  it('reopens persisted tabs and seeds only the initial conversation of a fresh task', async () => {
    await fc.assert(fc.asyncProperty(paneSeedScenarioArb(2), runPaneSeedScenario));
  });
});
