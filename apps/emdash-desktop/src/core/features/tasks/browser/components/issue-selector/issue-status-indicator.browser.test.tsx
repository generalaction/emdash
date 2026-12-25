import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { IssueStatusIndicator } from './issue-status-indicator';

beforeAll(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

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

it('cancelled icon uses the status-cancelled fill', async () => {
  await act(async () => root.render(<IssueStatusIndicator status="cancelled" />));
  const icon = host.querySelector('svg')!;
  expect([...icon.classList]).toContain('fill-status-cancelled');
  expect(icon.getAttribute('class')).not.toContain('canceled');
});
