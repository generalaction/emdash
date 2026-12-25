import { expect, it } from 'vitest';
import { DraftCommentsStore } from './draft-comments-store';

const target = { kind: 'working-tree', group: 'disk', path: 'a.ts' } as const;

it('refuses the 201st comment', () => {
  const store = new DraftCommentsStore('task');
  const add = (lineNumber: number) => store.addComment({ target, lineNumber, content: 'Note' });
  const ids = Array.from({ length: 200 }, (_, index) => add(index + 1));
  expect(store.count).toBe(200);

  expect(add(201)).toBeNull();
  expect(store.count).toBe(200);

  // Room again once one is gone.
  store.deleteComment(ids[0]!);
  expect(add(201)).not.toBeNull();
});
