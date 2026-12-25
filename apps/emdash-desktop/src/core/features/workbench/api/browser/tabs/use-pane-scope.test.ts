import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePaneScope } from './use-pane-scope';

const mocks = vi.hoisted(() => ({
  focusScope: vi.fn(),
  implementation: undefined as unknown,
  instance: { id: 'pane-scope' },
}));

vi.mock('@core/primitives/view-scopes/browser', () => ({
  focusScope: mocks.focusScope,
  scopes: { isWithinActivePath: () => false },
}));
vi.mock('@core/primitives/view-scopes/react', () => ({
  useViewScope: (_ref: unknown, implementation: unknown) => {
    mocks.implementation = implementation;
    return { instance: mocks.instance };
  },
}));

const provider = {
  setNextTabActive: vi.fn(),
  setPreviousTabActive: vi.fn(),
  setTabActiveIndex: vi.fn(),
  closeActiveTab: vi.fn(),
  focusActiveContent: vi.fn(),
};

function Pane() {
  usePaneScope('pane-1', provider);
  return null;
}

describe('usePaneScope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['workbench.tabNext', 'setNextTabActive'],
    ['workbench.tabPrev', 'setPreviousTabActive'],
    ['workbench.tabClose', 'closeActiveTab'],
    ['workbench.tabCycleNext', 'setNextTabActive'],
    ['workbench.tabCyclePrev', 'setPreviousTabActive'],
  ] as const)('%s calls %s and then focuses the tab content', (commandId, method) => {
    renderToStaticMarkup(createElement(Pane));
    const implementation = mocks.implementation as Record<string, () => { execute(): void }>;

    implementation[commandId]().execute();

    expect(provider[method]).toHaveBeenCalledOnce();
    expect(mocks.focusScope).toHaveBeenCalledExactlyOnceWith(mocks.instance);
    expect(provider[method].mock.invocationCallOrder[0]).toBeLessThan(
      mocks.focusScope.mock.invocationCallOrder[0]
    );
  });
});
