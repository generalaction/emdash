import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BranchNameField } from './branch-name-field';

vi.mock('@core/features/tasks/contributions/browser/task-config/task-config-context', () => ({
  useTaskConfig: () => ({ autoBranchName: false }),
}));

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

describe('BranchNameField', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  async function render(branchAlreadyExists: boolean) {
    await act(async () => {
      root.render(
        <BranchNameField
          state={{ branchName: 'feature/login', setBranchName: () => {}, branchAlreadyExists }}
        />
      );
    });
  }

  it('existing branch says the name is taken', async () => {
    await render(true);
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('choose another name');
    expect(host.textContent).not.toContain('will check it out');
    expect(host.querySelector('input')?.getAttribute('aria-invalid')).toBe('true');
  });

  it('shows no error for a new name', async () => {
    await render(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
