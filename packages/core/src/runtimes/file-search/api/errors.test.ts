import { describe, expect, it } from 'vitest';
import { contentSearchErrorSchema } from './errors';

describe('file-search errors', () => {
  it('does not expose engine-specific invalid-query failures for literal content search', () => {
    expect(() =>
      contentSearchErrorSchema.parse({ type: 'invalid-query', message: 'Invalid expression' })
    ).toThrow();
    expect(
      contentSearchErrorSchema.parse({
        type: 'content-search-unavailable',
        message: 'ripgrep is unavailable',
      })
    ).toMatchObject({ type: 'content-search-unavailable' });
  });
});
