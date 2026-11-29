import type { Post } from 'featurebase-node/resources/feedback/posts/posts';
import { describe, expect, it } from 'vitest';
import { toIssueData } from './mapper';

function post(content: string): Post {
  return {
    slug: 'post-1',
    title: 'Post',
    postUrl: 'https://feedback.example.com/p/post-1',
    content,
    status: { name: 'Open' },
    tags: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Post;
}

const description = (content: string) => toIssueData(post(content)).description;

describe('featurebase toIssueData description', () => {
  it('keeps escaped entity text literal instead of decoding it twice', () => {
    expect(description('<p>Use &amp;lt;script&amp;gt; tags</p>')).toBe('Use &lt;script&gt; tags');
    expect(description('<p>AT&amp;amp;T</p>')).toBe('AT&amp;T');
  });

  it('does not let stripping one tag leave markup behind', () => {
    expect(description('<p title="a>b">text</p>')).toBe('text');
    expect(description('<!-- a > b --><p>hi</p>')).toBe('hi');
    expect(description('<p>x</p><img src=x onerror=alert(1)//')).toBe('x');
  });

  it('keeps ordinary rich text, code, prose angle brackets, and non-ASCII text', () => {
    expect(
      description(
        '<p>It&#39;s &quot;great&quot; &amp; fast&nbsp;— a &lt; b, 3<4</p>' +
          '<pre><code>if (a &lt; b &amp;&amp; c) {}</code></pre><p>Grüße 日本語<br>line two</p>'
      )
    ).toBe('It\'s "great" & fast — a < b, 3<4\nif (a < b && c) {}\nGrüße 日本語\nline two');
    expect(description('<p>&lt;img src=x&gt; is literal text the author typed</p>')).toBe(
      '<img src=x> is literal text the author typed'
    );
  });

  it('returns undefined for empty or tag-only content', () => {
    expect(description('')).toBeUndefined();
    expect(description('<p><br></p>')).toBeUndefined();
  });
});
