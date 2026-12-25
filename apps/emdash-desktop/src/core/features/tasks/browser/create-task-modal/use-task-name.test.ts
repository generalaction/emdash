import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useTaskName,
  type TaskNameState,
} from '@core/features/tasks/api/browser/create-task-modal/use-task-name';

describe('useTaskName', () => {
  let dom: JSDOM;
  let root: Root;
  let state: TaskNameState;

  function Probe(props: { preserveCapitalization?: boolean }) {
    state = useTaskName(props);
    return null;
  }

  beforeEach(() => {
    dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(dom.window.document.getElementById('root')!);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    dom.window.close();
  });

  it('preserves capitalization when enabled', () => {
    act(() => root.render(createElement(Probe, { preserveCapitalization: true })));
    act(() => state.handleTaskNameChange('MyTask'));
    expect(state.taskName).toBe('MyTask');
    expect(state.effectiveTaskName).toBe('MyTask');
  });

  it('lowercases by default', () => {
    act(() => root.render(createElement(Probe)));
    act(() => state.handleTaskNameChange('MyTask'));
    expect(state.taskName).toBe('mytask');
  });
});
