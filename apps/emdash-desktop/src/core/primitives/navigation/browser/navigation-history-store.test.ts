import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '@core/primitives/json/api';
import type { ViewRef } from '@core/primitives/views/api';
import type { HistoryEntry } from '../api';
import { NavigationHistoryStore } from './navigation-history-store';
import {
  testHomeViewDef as homeViewDef,
  testProjectViewDef as projectViewDef,
  testSettingsViewDef as settingsViewDef,
  testTaskViewDef as taskViewDef,
} from './testing';

function entry(ref: ViewRef, location?: JsonValue, key = ref.key): HistoryEntry {
  return { ref, ...(location === undefined ? {} : { location }), key };
}

describe('NavigationHistoryStore', () => {
  it('annotates the current entry when its navigation key is unchanged', () => {
    const history = new NavigationHistoryStore();
    const first = entry(projectViewDef({ projectId: 'project-1' }));
    const second = entry(projectViewDef({ projectId: 'project-2' }));

    history.record(first);
    history.record(second);

    expect(history.entries).toEqual([second]);
    expect(history.index).toBe(0);
  });

  it('distinguishes task refs by their history key', () => {
    const history = new NavigationHistoryStore();
    const first = entry(taskViewDef({ projectId: 'project-1', taskId: 'task-1' }));
    const second = entry(taskViewDef({ projectId: 'project-1', taskId: 'task-2' }));

    history.record(first);
    history.record(first);
    history.record(second);

    expect(history.entries).toEqual([first, second]);
  });

  it('distinguishes locations by their folded key', () => {
    const history = new NavigationHistoryStore();
    const ref = taskViewDef({ projectId: 'project-1', taskId: 'task-1' });
    const first = entry(ref, { tabId: 'tab-1' }, `${ref.key}:tab-1`);
    const second = entry(ref, { tabId: 'tab-2' }, `${ref.key}:tab-2`);

    history.record(first);
    history.record(first);
    history.record(second);

    expect(history.entries).toEqual([first, second]);
  });

  it('truncates the forward stack when a traversal is recorded', () => {
    const history = new NavigationHistoryStore();
    const home = entry(homeViewDef());
    const project = entry(projectViewDef({ projectId: 'project-1' }));
    const settings = entry(settingsViewDef());
    history.record(home);
    history.record(project);
    history.record(settings);
    history.back(() => true);

    const next = entry(taskViewDef({ projectId: 'project-1', taskId: 'task-1' }));
    history.record(next);

    expect(history.entries).toEqual([home, project, next]);
    expect(history.index).toBe(2);
    expect(history.canGoForward).toBe(false);
  });

  it('keeps the newest 50 entries and the cursor on the newest entry', () => {
    const history = new NavigationHistoryStore();

    for (let index = 0; index < 51; index++) {
      const ref = taskViewDef({ projectId: 'project-1', taskId: `task-${index}` });
      history.record(entry(ref));
    }

    expect(history.entries).toHaveLength(50);
    expect(history.entries[0]?.ref.params).toMatchObject({ taskId: 'task-1' });
    expect(history.entries.at(-1)?.ref.params).toMatchObject({ taskId: 'task-50' });
    expect(history.index).toBe(49);
  });

  it('suppresses records while applying back and forward entries', () => {
    const history = new NavigationHistoryStore();
    const home = entry(homeViewDef());
    const project = entry(projectViewDef({ projectId: 'project-1' }));
    const settings = entry(settingsViewDef());
    const apply = vi.fn(() => {
      history.record(entry(taskViewDef({ projectId: 'project-1', taskId: 'task-1' })));
      return true;
    });
    history.record(home);
    history.record(project);
    history.record(settings);

    history.back(apply);
    history.forward(apply);

    expect(apply).toHaveBeenNthCalledWith(1, project);
    expect(apply).toHaveBeenNthCalledWith(2, settings);
    expect(history.entries).toEqual([home, project, settings]);
  });

  it('splices rejected entries while traversing', () => {
    const history = new NavigationHistoryStore();
    const home = entry(homeViewDef());
    const project = entry(projectViewDef({ projectId: 'project-1' }));
    const settings = entry(settingsViewDef());
    history.record(home);
    history.record(project);
    history.record(settings);

    history.back((candidate) => candidate.key !== project.key);

    expect(history.entries).toEqual([home, settings]);
    expect(history.current).toBe(home);
  });

  it('flattens adjacent equal keys created by pruning', () => {
    const history = new NavigationHistoryStore();
    const older = entry(settingsViewDef({ tab: 'general' }));
    const newer = entry(settingsViewDef({ tab: 'browser' }));
    history.record(older);
    history.record(entry(projectViewDef({ projectId: 'project-1' })));
    history.record(newer);

    history.prune((candidate) => candidate.ref.viewId === 'project');

    expect(history.entries).toEqual([newer]);
    expect(history.current).toBe(newer);
    expect(history.index).toBe(0);
  });

  it('moves back to the nearest earlier page when the current page is pruned', () => {
    const history = new NavigationHistoryStore();
    const a = entry(homeViewDef(), undefined, 'A');
    const b = entry(projectViewDef({ projectId: 'project-1' }), undefined, 'B');
    const c = entry(settingsViewDef(), undefined, 'C');
    const d = entry(taskViewDef({ projectId: 'project-1', taskId: 'd' }), undefined, 'D');
    for (const item of [a, b, c, d]) history.record(item);
    history.back(() => true);

    history.prune((candidate) => candidate.key === 'A' || candidate.key === 'C');

    expect(history.entries).toEqual([b, d]);
    expect(history.current).toBe(b);
    expect(history.canGoForward).toBe(true);
  });

  it('keeps the nearest earlier page when a later duplicate is merged', () => {
    const history = new NavigationHistoryStore();
    const settings = entry(settingsViewDef(), undefined, 'Settings');
    const project = entry(projectViewDef({ projectId: 'p2' }), undefined, 'P2');
    const task = entry(taskViewDef({ projectId: 'p2', taskId: 'task' }), undefined, 'task');
    const duplicateProject = entry(projectViewDef({ projectId: 'p2' }), undefined, 'P2');
    history.replace([settings, project, task, duplicateProject], 2);

    history.prune((item) => item.key === 'task');

    expect(history.entries).toEqual([settings, duplicateProject]);
    expect(history.current).toBe(duplicateProject);
    expect(history.canGoBack).toBe(true);
  });

  it('keeps the current page when pruning an earlier duplicate sequence', () => {
    const history = new NavigationHistoryStore();
    const firstA = entry(homeViewDef(), undefined, 'A');
    const x = entry(projectViewDef({ projectId: 'x' }), undefined, 'X');
    const secondA = entry(homeViewDef(), undefined, 'A');
    const b = entry(settingsViewDef(), undefined, 'B');
    const c = entry(taskViewDef({ projectId: 'project-1', taskId: 'c' }), undefined, 'C');
    for (const item of [firstA, x, secondA, b, c]) history.record(item);
    history.back(() => true);

    history.prune((item) => item.key === 'X');

    expect(history.current).toBe(b);
    expect(history.entries).toEqual([secondA, b, c]);
  });

  it('keeps the later duplicate when pruning between the current page and its duplicate', () => {
    const history = new NavigationHistoryStore();
    const x = entry(projectViewDef({ projectId: 'x' }), undefined, 'X');
    const firstA = entry(homeViewDef(), undefined, 'A');
    const b = entry(settingsViewDef(), undefined, 'B');
    const secondA = entry(homeViewDef(), undefined, 'A');
    history.replace([x, firstA, b, secondA], 1);

    history.prune((item) => item.key === 'B');

    expect(history.entries).toEqual([x, secondA]);
    expect(history.current).toBe(secondA);
  });

  it('keeps the current page whenever pruning removes a different page', () => {
    const page = fc.constantFrom('A', 'B', 'C');
    // Few pages, each repeated up to three times in a row, so that merging moves the cursor often.
    const keysWithRepeats = fc
      .array(fc.tuple(page, fc.integer({ min: 1, max: 3 })), { minLength: 1, maxLength: 10 })
      .map((runs) => runs.flatMap(([key, count]) => Array<string>(count).fill(key)));
    fc.assert(
      fc.property(keysWithRepeats, fc.nat(), page, (keys, rawIndex, removedKey) => {
        const history = new NavigationHistoryStore();
        const entries = keys.map((key) => entry(homeViewDef(), undefined, key));
        const index = rawIndex % entries.length;
        history.replace(entries, index);
        const currentKey = history.current!.key;

        history.prune((item) => item.key === removedKey);

        const survivingKeys: string[] = [];
        for (const key of keys) {
          if (key === removedKey || survivingKeys.at(-1) === key) continue;
          survivingKeys.push(key);
        }
        expect(history.entries.map((entry) => entry.key)).toEqual(survivingKeys);

        if (currentKey !== removedKey) {
          expect(history.current?.key).toBe(currentKey);
          return;
        }

        const nearestEarlier = keys
          .slice(0, index)
          .reverse()
          .find((key) => key !== removedKey);
        const nearestLater = keys.slice(index + 1).find((key) => key !== removedKey);
        expect(history.current?.key).toBe(nearestEarlier ?? nearestLater);
      }),
      { numRuns: 500 }
    );
  });

  it('finds the nearest matching entry before the cursor', () => {
    const history = new NavigationHistoryStore();
    const home = entry(homeViewDef());
    const project = entry(projectViewDef({ projectId: 'project-1' }));
    history.record(home);
    history.record(project);
    history.record(entry(settingsViewDef()));

    expect(history.nearestBefore((candidate) => candidate.ref.viewId !== 'settings')).toBe(project);
  });
});
