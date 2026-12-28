import { describe, expect, it } from 'vitest';
import { resolveWorkspaceResourcePath } from '@core/features/editor/api/browser/renderers/workspace-resource-path';

const workspacePath = '/repo';

describe('resolveWorkspaceResourcePath', () => {
  it('resolves relative resources against the containing file directory', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/docs/readme.md',
        resourcePath: 'images/logo.png',
      })
    ).toBe('/repo/docs/images/logo.png');
  });

  it('anchors root-anchored resources at the workspace root, not the machine root', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/docs/readme.md',
        resourcePath: '/assets/a.png',
      })
    ).toBe('/repo/assets/a.png');
  });

  it('resolves parent traversal that stays inside the workspace', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/docs/readme.md',
        resourcePath: '../assets/a.png',
      })
    ).toBe('/repo/assets/a.png');
  });

  it('returns null when a resource escapes the workspace root', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/readme.md',
        resourcePath: '../secrets.txt',
      })
    ).toBeNull();
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/docs/readme.md',
        resourcePath: '/../../etc/passwd',
      })
    ).toBeNull();
  });

  it('returns null for external and special references', () => {
    for (const resourcePath of [
      'https://example.com/a.png',
      'data:image/png;base64,xxxx',
      'mailto:a@b.com',
      '//cdn.example.com/a.png',
      '#anchor',
    ]) {
      expect(
        resolveWorkspaceResourcePath({
          workspacePath,
          containingFilePath: '/repo/readme.md',
          resourcePath,
        })
      ).toBeNull();
    }
  });

  it('fails closed when the workspace root is unknown', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath: undefined,
        containingFilePath: '/repo/readme.md',
        resourcePath: 'images/logo.png',
      })
    ).toBeNull();
  });

  it('strips query and fragment before resolving', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/readme.md',
        resourcePath: 'images/logo.png?v=2#x',
      })
    ).toBe('/repo/images/logo.png');
  });

  it('supports Windows-drive workspace roots', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath: 'C:/repo',
        containingFilePath: 'C:/repo/docs/readme.md',
        resourcePath: '/assets/a.png',
      })
    ).toBe('C:\\repo\\assets\\a.png');
  });

  it('round-trips UNC workspace roots without collapsing the share prefix', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath: '\\\\server\\share\\repo',
        containingFilePath: '\\\\server\\share\\repo\\docs\\readme.md',
        resourcePath: '../assets/logo.png',
      })
    ).toBe('\\\\server\\share\\repo\\assets\\logo.png');
  });

  it('compares Windows containment case-insensitively', () => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath: 'C:\\Repo',
        containingFilePath: 'c:\\repo\\docs\\readme.md',
        resourcePath: '../assets/logo.png',
      })
    ).toBe('C:\\repo\\assets\\logo.png');
  });

  it.each([
    ['my%20notes/diagram%201.png', '/repo/docs/my notes/diagram 1.png'],
    ['my notes/diagram 1.png', '/repo/docs/my notes/diagram 1.png'],
    ['caf%C3%A9.md', '/repo/docs/café.md'],
    ['/assets/my%20img.png', '/repo/assets/my img.png'],
    ['%2Fassets/img.png', '/repo/assets/img.png'],
    ['a%2Fb.md', '/repo/docs/a/b.md'],
    ['%2e%2e/assets/a.png', '/repo/assets/a.png'],
    // Edge spaces: only the reference's own outer whitespace is trimmed.
    ['%20note.md', '/repo/docs/ note.md'],
    ['note.md', '/repo/docs/note.md'],
    ['  %20note.md  ', '/repo/docs/ note.md'],
    ['file%20', '/repo/docs/file '],
    ['file%20#top', '/repo/docs/file '],
    // Encoded delimiters are part of the name; literal ones end the path.
    ['my%20notes/what%3F.md', '/repo/docs/my notes/what?.md'],
    ['issue%231.md#heading', '/repo/docs/issue#1.md'],
    ['a%3Fb.md?v=2#frag', '/repo/docs/a?b.md'],
    ['a.md#x%2F..%2F..?y', '/repo/docs/a.md'],
    // Literal and malformed `%`, and a single round of decoding.
    ['100%25.md', '/repo/docs/100%.md'],
    ['100%.md', '/repo/docs/100%.md'],
    ['a%ZZ.md', '/repo/docs/a%ZZ.md'],
    ['my%20notes/100%_done.md', '/repo/docs/my notes/100%_done.md'],
    ['100%_my%20file.md', '/repo/docs/100%_my file.md'],
    ['my%20notes/%FF.md', '/repo/docs/my notes/%FF.md'],
    ['a%2520b.md', '/repo/docs/a%20b.md'],
    ['%252e%252e/%252e%252e/a.png', '/repo/docs/%2e%2e/%2e%2e/a.png'],
    // An encoded colon does not make a scheme.
    ['notes%3A1.md', '/repo/docs/notes:1.md'],
  ])('decodes the reference %j', (resourcePath, expected) => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath,
        containingFilePath: '/repo/docs/readme.md',
        resourcePath,
      })
    ).toBe(expected);
  });

  it.each([
    ['my%20notes/what%231.md#top', 'C:\\repo\\my notes\\what#1.md'],
    ['a%5Cb.md', 'C:\\repo\\a\\b.md'],
    ['%20note.md', 'C:\\repo\\ note.md'],
  ])('decodes the reference %j in a Windows workspace', (resourcePath, expected) => {
    expect(
      resolveWorkspaceResourcePath({
        workspacePath: 'C:\\repo',
        containingFilePath: 'C:\\repo\\readme.md',
        resourcePath,
      })
    ).toBe(expected);
  });

  describe.each([
    ['POSIX', '/repo', '/repo/readme.md'],
    ['Windows', 'C:\\repo', 'C:\\repo\\readme.md'],
    ['UNC', '\\\\server\\share\\repo', '\\\\server\\share\\repo\\readme.md'],
  ])('in a %s workspace', (_style, root, containingFilePath) => {
    it.each([
      // Traversal, plain and encoded.
      '../secret.png',
      '..\\secret.png',
      '%2e%2e/secret.png',
      '.%2E/secret.png',
      '%2e%2e%2fsecret.png',
      '%2e%2e%5csecret.png',
      'a/%2e%2e/%2e%2e/secret.png',
      '/%2e%2e/secret.png',
      '%2e%2e/repo-other/secret.png',
      '%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/secret.png',
      // Other hosts and drives.
      '//evil.com/a.png',
      '\\\\server\\share',
      '%2f%2fevil.com/a.png',
      '/%2fevil.com/a.png',
      '%5c%5cserver\\share',
      '%5C/server/share/a.png',
      'D%3A%5Csecret.png',
      // Schemes.
      'http://example.com/a.png',
      'HTTPS://example.com/my%20a.png',
      'data:image/png;base64,xxxx',
      'file:///repo/a.png',
      'javascript:alert(1)',
      'mailto:a@b.com',
      // Null bytes, and references without a path.
      'a%00.png',
      'a\0.png',
      '#anchor-only',
      '?query-only',
      '',
      '   ',
    ])('rejects %j', (resourcePath) => {
      expect(
        resolveWorkspaceResourcePath({ workspacePath: root, containingFilePath, resourcePath })
      ).toBeNull();
    });
  });
});
