// @vitest-environment jsdom
// Laws: for every page of scripts and stylesheets, each resource's fate follows from its file and
// the budget (unreadable: left alone; over the per-resource limit: removed; loads in reference
// order until one would cross the total budget, after which every later one is removed), and
// (1) an element the preview loads becomes a data URL without integrity that runs exactly the
// bytes of the file it names, and an element it leaves alone keeps every attribute; (2) loaded
// bytes never exceed the budget.
// Guards: 13b00f2821 (#3479) drop integrity when the preview rewrites a script or stylesheet (law 1)
// Guards: 831eef1939 (#3479) load preview code from data URLs so it runs byte-for-byte unchanged
//   (law 1; only the HTML-preview half, not the issue-context half)
// Guards: 7184fb980a (#3537) latch the HTML preview 8 MiB budget once crossed (law 2)
import { decodeResourceUri, formatAbsolute } from '@emdash/core/primitives/path/api';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_HTML_PREVIEW_RESOURCE_BYTES,
  MAX_HTML_PREVIEW_TOTAL_BYTES,
  processHtmlForPreview,
} from './html-renderer';

type WorkspaceFile = { content: string; totalSize: number } | null;

// The workspace's files by native path; `null` cannot be read.
const workspace = vi.hoisted(() => ({ files: new Map<string, WorkspaceFile>() }));

vi.mock('@core/features/files/api/browser/client', async () => {
  const { hostPathFromNative } = await import('@core/primitives/desktop-runtime/api');
  const pathOf = (uri: string) => {
    const decoded = decodeResourceUri(uri);
    if (!decoded.success) throw new Error(decoded.error.message);
    return formatAbsolute(decoded.data.path);
  };
  return {
    getFilesClient: async () => ({
      fs: {
        realPath: async ({ uri }: { uri: string }) => ({
          success: true,
          data: { path: hostPathFromNative(pathOf(uri)) },
        }),
        readText: async ({ uri, options }: { uri: string; options?: { maxBytes?: number } }) => {
          const file = workspace.files.get(pathOf(uri));
          if (!file) return { success: false, error: { type: 'not-found', path: pathOf(uri) } };
          const truncated = options?.maxBytes !== undefined && file.totalSize > options.maxBytes;
          return {
            success: true,
            data: {
              content: truncated ? '' : file.content,
              totalSize: file.totalSize,
              truncated,
              binary: false,
            },
          };
        },
      },
    }),
  };
});
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => ({ path: '/ws', sshConnectionId: undefined }),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open: () => {} } }),
}));
// Only the HTML processing runs here; the UI kit is not rendered.
vi.mock('@emdash/ui/react/primitives', () => ({ Alert: () => null }));
// No page here references an image.
vi.mock('@core/features/files/api/browser/file-content', () => ({
  readImageFile: async () => ({ success: false, error: { type: 'unavailable', message: '' } }),
}));

const MIB = 1024 * 1024;
const timeout = Math.max(15_000, 30 * (fc.readConfigureGlobal().numRuns ?? 100));
const interrupt = {
  interruptAfterTimeLimit: Math.floor(timeout * 0.8),
  markInterruptAsFailure: true,
};

type Ref = { kind: 'script' | 'stylesheet'; file: number; integrity: string | null };

// Source text full of sequences that end or confuse an inline <script>/<style>.
const sourceArb = fc.string({
  unit: fc.oneof(
    fc.constantFrom('</script>', '</SCRIPT ', '</style>', '<!--', '-->', '</', '<', '$&', '"'),
    fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 })
  ),
  maxLength: 8,
});
// Sizes near the per-resource limit, so a handful of files reach the total budget.
const sizeArb = fc.oneof(
  { arbitrary: fc.constantFrom(MIB, 1.5 * MIB, 2 * MIB - 1, 2 * MIB, 2 * MIB + 1), weight: 4 },
  { arbitrary: fc.integer({ min: 0, max: 2 * MIB }), weight: 2 },
  { arbitrary: fc.integer({ min: 0, max: 1024 }), weight: 1 }
);
const fileArb = fc.option(fc.record({ content: sourceArb, totalSize: sizeArb }), {
  freq: 6,
  nil: null,
});
const refArb = (fileCount: number) =>
  fc.record({
    kind: fc.constantFrom<Ref['kind']>('script', 'stylesheet'),
    file: fc.nat({ max: fileCount - 1 }),
    integrity: fc.option(fc.constantFrom('sha384-abc', 'sha256-x y'), { nil: null }),
  });
const FILE_COUNT = 10;
// Mostly distinct (kind, file) references, so a page reads enough bytes to reach the budget.
const pageArb = fc.record({
  files: fc.array(fileArb, { minLength: FILE_COUNT, maxLength: FILE_COUNT }),
  refs: fc
    .tuple(
      fc.uniqueArray(refArb(FILE_COUNT), {
        selector: (ref) => `${ref.kind}:${ref.file}`,
        minLength: 1,
        maxLength: 12,
      }),
      fc.array(refArb(FILE_COUNT), { maxLength: 2 })
    )
    .map(([distinct, repeated]) => [...distinct, ...repeated]),
});

function fileName(ref: Ref): string {
  return `f${ref.file}.${ref.kind === 'script' ? 'js' : 'css'}`;
}

function refHtml(ref: Ref, index: number): string {
  const integrity = ref.integrity === null ? '' : ` integrity="${ref.integrity}"`;
  return ref.kind === 'script'
    ? `<script id="r${index}" src="${fileName(ref)}"${integrity} crossorigin="anonymous"></script>`
    : `<link id="r${index}" rel="stylesheet" href="${fileName(ref)}"${integrity}>`;
}

async function preview(files: readonly WorkspaceFile[], refs: readonly Ref[]) {
  workspace.files.clear();
  for (const ref of refs) workspace.files.set(`/ws/${fileName(ref)}`, files[ref.file] ?? null);
  const input = `<html><head>${refs.map(refHtml).join('')}</head><body></body></html>`;
  const html = await processHtmlForPreview(input, '/ws/index.html', '/ws', undefined);
  return {
    before: new DOMParser().parseFromString(input, 'text/html'),
    after: new DOMParser().parseFromString(html, 'text/html'),
  };
}

type Outcome =
  | { kind: 'loaded'; source: string; dataUrl: boolean; el: Element }
  | { kind: 'unchanged'; el: Element }
  | { kind: 'removed' };

/** What the preview did with the element: loaded code, left it alone, or dropped it. */
function outcomeOf(ref: Ref, index: number, after: Document): Outcome {
  const el = after.getElementById(`r${index}`);
  if (!el) return { kind: 'removed' };
  const url = el.getAttribute(ref.kind === 'script' ? 'src' : 'href');
  if (url === fileName(ref)) return { kind: 'unchanged', el };
  if (url?.startsWith('data:')) {
    const base64 = url.slice(url.indexOf(',') + 1);
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    return { kind: 'loaded', source: new TextDecoder().decode(bytes), dataUrl: true, el };
  }
  // Inlined code (no src): what the browser runs is the element's text.
  return { kind: 'loaded', source: el.textContent ?? '', dataUrl: false, el };
}

function attributesOf(el: Element, without: readonly string[] = []): Array<[string, string]> {
  return Array.from(el.attributes, (attr): [string, string] => [attr.name, attr.value]).filter(
    ([name]) => !without.includes(name)
  );
}

/**
 * Walks the page's distinct (kind, file) resources in first-reference order, the order the
 * preview reads them, and checks each element's fate against the one derived from its file and
 * the budget: unreadable -> left alone; over the per-resource limit -> removed; would cross the
 * total budget -> removed, and every later resource removed too; otherwise loaded. Every
 * reference to one resource shares its fate. Returns the loaded bytes.
 */
function expectFates(files: readonly WorkspaceFile[], refs: readonly Ref[], after: Document) {
  const fates = new Map<string, Outcome['kind']>();
  let accepted = 0;
  let latched = false;
  for (const [index, ref] of refs.entries()) {
    const key = `${ref.kind}:${ref.file}`;
    const actual = outcomeOf(ref, index, after).kind;
    const label = `r${index} ${fileName(ref)}`;
    const shared = fates.get(key);
    if (shared !== undefined) {
      expect(actual, `${label} differs from its first reference`).toBe(shared);
      continue;
    }
    fates.set(key, actual);
    const file = files[ref.file] ?? null;
    let expected: Outcome['kind'];
    if (latched) expected = 'removed';
    else if (file === null) expected = 'unchanged';
    else if (file.totalSize > MAX_HTML_PREVIEW_RESOURCE_BYTES) expected = 'removed';
    else if (accepted + file.totalSize > MAX_HTML_PREVIEW_TOTAL_BYTES) {
      expected = 'removed';
      latched = true;
    } else expected = 'loaded';
    // Resources are read in small batches; once the budget is exactly full, the preview may skip
    // the rest at the next batch instead of reading it, and then nothing after it loads.
    if (accepted >= MAX_HTML_PREVIEW_TOTAL_BYTES && actual === 'removed' && expected !== actual) {
      expected = 'removed';
      latched = true;
    }
    expect(actual, label).toBe(expected);
    if (actual === 'loaded') accepted += file?.totalSize ?? 0;
  }
  return accepted;
}

describe('processHtmlForPreview properties', () => {
  it(
    'for every page of scripts and stylesheets, each resource gets the fate its file and the budget give it, a rewritten element is a data URL without integrity that runs exactly the file it names, and an element left alone keeps every attribute',
    async () => {
      await fc.assert(
        fc.asyncProperty(pageArb, async ({ files, refs }) => {
          const { before, after } = await preview(files, refs);
          expectFates(files, refs, after);
          for (const [index, ref] of refs.entries()) {
            const outcome = outcomeOf(ref, index, after);
            const original = before.getElementById(`r${index}`)!;
            if (outcome.kind === 'loaded') {
              expect(outcome.el.hasAttribute('integrity')).toBe(false);
              expect(outcome.source).toBe(files[ref.file]?.content);
              expect(outcome.dataUrl, `r${index} is loaded from a data URL`).toBe(true);
              const url = ref.kind === 'script' ? 'src' : 'href';
              expect(attributesOf(outcome.el, [url])).toEqual(
                attributesOf(original, [url, 'integrity'])
              );
            } else if (outcome.kind === 'unchanged') {
              expect(attributesOf(outcome.el)).toEqual(attributesOf(original));
            }
          }
        }),
        interrupt
      );
    },
    timeout
  );

  it(
    'for every sequence of resource reads, the resources that load are exactly those that fit, in order, until one would cross the total budget, after which none loads, and loaded bytes never exceed the budget',
    async () => {
      await fc.assert(
        fc.asyncProperty(pageArb, async ({ files, refs }) => {
          const { after } = await preview(files, refs);
          const accepted = expectFates(files, refs, after);
          expect(accepted).toBeLessThanOrEqual(MAX_HTML_PREVIEW_TOTAL_BYTES);
        }),
        interrupt
      );
    },
    timeout
  );
});
