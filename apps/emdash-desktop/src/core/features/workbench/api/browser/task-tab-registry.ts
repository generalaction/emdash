/**
 * Task-view tab registry.
 *
 * Instantiates the generic tab-view factory with task-specific providers.
 * This composition belongs to the workbench feature; the workbench-shell
 * primitive owns only the generic tab engine. The pane-layout snapshot
 * memento is supplied per task view by TaskComposition.
 */
import { taskTabContributions } from '@core/manifests/browser/task-tab-contributions';
import { createTabView } from '@core/primitives/workbench-shell/browser/tabs/tab-view-factory';

export const taskTabView = createTabView(taskTabContributions);

export const { useTabLayout, useTabSelection } = taskTabView;
