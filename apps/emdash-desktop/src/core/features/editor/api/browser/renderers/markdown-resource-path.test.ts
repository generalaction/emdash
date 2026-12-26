import { describe, expect, it } from 'vitest';
import { decodeMarkdownResourcePath } from '@core/features/editor/api/browser/renderers/markdown-resource-path';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';

describe('decodeMarkdownResourcePath', () => {
  it('decodes escaped spaces and non-ASCII characters', () => {
    expect(decodeMarkdownResourcePath('docs/my%20shot.png')).toBe('docs/my shot.png');
    expect(decodeMarkdownResourcePath('assets/%E5%9B%BE%E7%89%87.png')).toBe('assets/图片.png');
  });

  it('returns a path without escapes unchanged', () => {
    expect(decodeMarkdownResourcePath('../R&D/a+b.png')).toBe('../R&D/a+b.png');
  });

  it('drops the query and fragment', () => {
    expect(decodeMarkdownResourcePath('a.png?v=2#x')).toBe('a.png');
    expect(decodeMarkdownResourcePath('User%20Guide.md#set%20up')).toBe('User Guide.md');
    expect(decodeMarkdownResourcePath('#top')).toBe('');
  });

  it('decodes an escaped percent sign once', () => {
    expect(decodeMarkdownResourcePath('100%25.png')).toBe('100%.png');
    expect(decodeMarkdownResourcePath('a%2520b.png')).toBe('a%20b.png');
  });

  it('keeps a literal percent sign and escapes that are not UTF-8', () => {
    expect(decodeMarkdownResourcePath('100%.png')).toBe('100%.png');
    expect(decodeMarkdownResourcePath('sale%2050%off.png')).toBe('sale 50%off.png');
    expect(decodeMarkdownResourcePath('caf%E9.png')).toBe('caf%E9.png');
  });

  it('keeps a path encoded when it escapes a query or fragment delimiter', () => {
    expect(decodeMarkdownResourcePath('C%23.md')).toBe('C%23.md');
    expect(decodeMarkdownResourcePath('my%20notes/what%3F.md')).toBe('my%20notes/what%3F.md');
  });

  it('leaves containment to the workspace resolver, which checks the decoded path', () => {
    const resolve = (url: string) =>
      resolveWorkspaceResourcePath({
        workspacePath: '/repo',
        containingFilePath: '/repo/docs/readme.md',
        resourcePath: decodeMarkdownResourcePath(url),
      });
    expect(resolve('..%2Fassets%2Fmy%20shot.png')).toBe('/repo/assets/my shot.png');
    expect(resolve('..%2F..%2Fetc%2Fpasswd')).toBeNull();
    expect(resolve('%2E%2E/%2E%2E/etc/passwd')).toBeNull();
    expect(resolve('%2F%2Fcdn.example.com/a.png')).toBeNull();
  });
});
