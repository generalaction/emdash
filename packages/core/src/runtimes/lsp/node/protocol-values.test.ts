import { describe, expect, it } from 'vitest';
import { parseNativeAbsolute } from '#primitives/path/api';
import {
  documentUri,
  documentUriKey,
  parseHover,
  parseLocations,
  projectSessionState,
} from './protocol-values';

const range = { start: { line: 1, character: 2 }, end: { line: 2, character: 3 } };
const native = process.platform === 'win32' ? 'C:\\work space\\a#b.ts' : '/work space/a#b.ts';
function absolute() {
  const result = parseNativeAbsolute(native);
  if (!result.success) throw new Error(result.error.message);
  return result.data;
}

describe('language protocol boundaries', () => {
  it('matches Windows drive spellings without folding directory or filename case', () => {
    const key = (uri: string) => documentUriKey(uri, true);
    expect(key('file:///C:/a/b.ts')).toBe(key('file:///c:/a/b.ts'));
    expect(key('file:///C:/a/b.ts')).toBe(key('file:///c%3A/a/b.ts'));
    expect(key('file:///C:/a/b.ts')).not.toBe(key('file:///D:/a/b.ts'));
    expect(key('file:///C:/a/b.ts')).not.toBe(key('file:///c%3A/A/B.ts'));
    expect(key('file://SERVER/share/(x)')).toBe(key('file://server/share/%28x%29'));
    expect(key('file://server/share/x')).not.toBe(key('file://other/share/x'));
    expect(key('file://server/share/x')).not.toBe(key('file://server/Share/x'));
    expect(key('file://server/share/x')).not.toBe(key('file:///server/share/x'));
  });
  it('matches escaped path segments without merging distinct POSIX filenames', () => {
    const key = (uri: string) => documentUriKey(uri, false);
    expect(key("file:///app/(group)/@scope/it's/a+b/é x")).toBe(
      key('file:///app/%28group%29/%40scope/it%27s/a%2bb/%c3%a9%20x')
    );
    expect(key('file:///C:/x')).not.toBe(key('file:///c:/x'));
    expect(key('file:///app/Main.ts')).not.toBe(key('file:///app/main.ts'));
    expect(key('file:///a+b')).not.toBe(key('file:///a%20b'));
    expect(key('file:///a%2Fb')).not.toBe(key('file:///a/b'));
    expect(key('file:///a%252Bb')).not.toBe(key('file:///a%2Bb'));
    expect(key('file:///a%23b')).not.toBe(key('file:///a#b'));
    expect(key('file:///a%3Fb')).not.toBe(key('file:///a?b'));
    expect(key('file:///é')).not.toBe(key('file:///e\u0301'));
  });
  it.each(['untitled:(x)', 'git:///x%40y', 'not a URI', 'file:///a/%', 'file:///a/%FF'])(
    'leaves unsupported or malformed URI %s unchanged',
    (uri) => expect(documentUriKey(uri, false)).toBe(uri)
  );
  it('round-trips spaces, reserved characters and host-native roots through file URIs', () => {
    const uri = documentUri(absolute());
    expect(uri).toContain('work%20space');
    expect(uri).toContain('a%23b.ts');
    expect(parseLocations({ uri, range })).toEqual([{ path: absolute(), range }]);
  });
  it('uses the target selection range and retains the origin of a LocationLink', () => {
    const selection = { start: range.start, end: range.start };
    expect(
      parseLocations([
        {
          targetUri: documentUri(absolute()),
          targetRange: range,
          targetSelectionRange: selection,
          originSelectionRange: range,
        },
      ])
    ).toEqual([{ path: absolute(), range: selection, originRange: range }]);
  });
  it('ignores virtual and network locations that cannot be opened as host files', () => {
    expect(
      parseLocations([
        { uri: 'untitled:virtual', range },
        { uri: 'https://example.com/a.ts', range },
      ])
    ).toEqual([]);
    expect(parseLocations(null)).toEqual([]);
  });
  it('rejects malformed locations instead of guessing coordinates', () => {
    expect(() =>
      parseLocations({ uri: 'file:///a', range: { start: { line: -1, character: 0 } } })
    ).toThrow();
  });
  it('renders marked strings and plaintext without converting literal markup to trusted HTML', () => {
    expect(
      parseHover({ contents: { kind: 'plaintext', value: '<script>x</script> ```' }, range })
    ).toEqual({ contents: '````\n<script>x</script> ```\n````', range });
    expect(
      parseHover({
        contents: ['Description', { language: 'typescript', value: 'const a: string' }],
      })?.contents
    ).toBe('Description\n\n```typescript\nconst a: string\n```');
    expect(parseHover(null)).toBeNull();
  });
  it('projects negotiated capabilities and drops diagnostics for unsupported URIs', () => {
    expect(
      projectSessionState({
        phase: 'ready',
        generation: '1',
        capabilities: {
          hoverProvider: {},
          definitionProvider: false,
          typeDefinitionProvider: true,
        },
        diagnostics: [{ uri: 'untitled:x', diagnostics: [] }],
      })
    ).toEqual({
      phase: 'ready',
      generation: '1',
      capabilities: { hover: true, definition: false, typeDefinition: true, references: false },
      diagnostics: [],
    });
  });
});
