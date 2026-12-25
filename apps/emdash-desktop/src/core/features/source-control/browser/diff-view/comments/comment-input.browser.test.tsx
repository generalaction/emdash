import '@emdash/ui/style.css';
import { afterEach, expect, it } from 'vitest';
import { cleanup, render } from 'vitest-browser-react';
import { page } from 'vitest/browser';
import { CommentInput } from './comment-input';

afterEach(async () => {
  await cleanup();
});

it('renders the add-comment heading without literal quote marks', async () => {
  await render(
    <CommentInput lineNumber={12} onSubmit={() => undefined} onCancel={() => undefined} />
  );

  expect(page.locator('div.text-sm.leading-none.font-semibold').element().textContent).toBe(
    'Add comment(Line 12)'
  );
});
