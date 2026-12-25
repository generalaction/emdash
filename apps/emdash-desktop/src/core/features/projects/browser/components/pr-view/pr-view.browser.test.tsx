import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { FilterButton } from './pr-view';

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

it('filter trigger keeps disabled and active classes separate', async () => {
  await act(async () =>
    root.render(
      <FilterButton label="Author" active disabled>
        {null}
      </FilterButton>
    )
  );
  const classes = [...host.querySelector('button')!.classList];
  expect(classes).toContain('disabled:opacity-40');
  expect(classes).toContain('font-medium');
});
