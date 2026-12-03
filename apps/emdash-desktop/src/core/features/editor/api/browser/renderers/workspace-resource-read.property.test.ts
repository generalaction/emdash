// Laws: (1) for every extension, an image the host cannot type gets a type only from an own
// entry of the image table, else stays application/octet-stream; (2) a preview resource is read
// iff its real path lies under the workspace root's real path, compared code point for code point.
// Guards: 2b60495dfb (#3546) look up preview image types in a map (`constructor`, `__proto__`)
// Guards: 5ea87e9ccf (#3546) compare preview resource paths exactly (no Unicode folding); only
//   the containment hunk (`containsAbsolute` -> `exactPaths.contains`)
// Guards: 544117d2b5 (#3546) keep preview resource reads inside the workspace; only the
//   containment check in the new reader, not the markdown/HTML wiring
import { decodeResourceUri, formatAbsolute } from '@emdash/core/primitives/path/api';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceResourceReader } from './workspace-resource-read';

// Real paths reported by the host, keyed by the native path the reader asks about.
const host = vi.hoisted(() => ({ realPaths: new Map<string, string>() }));

vi.mock('@core/features/files/api/browser/client', async () => {
  const { hostPathFromNative } = await import('@core/primitives/desktop-runtime/api');
  return {
    getFilesClient: async () => ({
      fs: {
        realPath: async ({ uri }: { uri: string }) => {
          const decoded = decodeResourceUri(uri);
          if (!decoded.success) return { success: false, error: decoded.error };
          const asked = formatAbsolute(decoded.data.path);
          const real = host.realPaths.get(asked) ?? asked;
          return { success: true, data: { path: hostPathFromNative(real) } };
        },
        readText: async () => ({
          success: true,
          data: { content: 'CONTENT', totalSize: 7, truncated: false, binary: false },
        }),
      },
    }),
  };
});

// The host names the bytes it cannot type `application/octet-stream`.
vi.mock('@core/features/files/api/browser/file-content', () => ({
  readImageFile: async () => ({
    success: true,
    data: {
      dataUrl: 'data:application/octet-stream;base64,AA==',
      mimeType: 'application/octet-stream',
      truncated: false,
    },
  }),
}));

// The documented fallback table, as an oracle that only ever consults its own keys.
const IMAGE_TYPE_ORACLE: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
};

const extensionArb = fc.oneof(
  fc.constantFrom(...Object.getOwnPropertyNames(Object.prototype)),
  fc.mixedCase(fc.constantFrom(...Object.keys(IMAGE_TYPE_ORACLE))),
  fc.string({ maxLength: 8 }).filter((ext) => !/[./\\\0]/u.test(ext))
);

// Segment classes whose members differ only by case, Unicode normal form or a compatibility
// character (`\u212A` KELVIN SIGN normalises to `K`); a twin is another member of the same class.
const SEGMENT_CLASSES: readonly (readonly string[])[] = [
  ['caf\u00e9', 'cafe\u0301'],
  ['K', '\u212A'],
  ['a', 'A'],
  ['x'],
];
const segmentArb = fc
  .constantFrom(...SEGMENT_CLASSES)
  .chain((members) => fc.constantFrom(...members));
const segmentsArb = fc.array(segmentArb, { minLength: 1, maxLength: 3 });
/** The same path with each segment replaced by an arbitrary twin, then 0-2 more segments. */
const twinOf = (segments: readonly string[]) =>
  fc
    .tuple(
      fc.tuple(
        ...segments.map((segment) =>
          fc.constantFrom(...SEGMENT_CLASSES.find((members) => members.includes(segment))!)
        )
      ),
      fc.array(segmentArb, { maxLength: 2 })
    )
    .map(([twins, more]) => [...twins, ...more]);
// Roots and targets: unrelated, or the target a twin of the root (equal, inside, or folded).
const rootAndTargetArb = segmentsArb.chain((root) =>
  fc.tuple(
    fc.constant(root),
    fc.oneof({ arbitrary: segmentsArb, weight: 1 }, { arbitrary: twinOf(root), weight: 2 })
  )
);

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.every((segment, index) => path[index] === segment);
}

describe('workspace resource reader properties', () => {
  it('for every extension string, a typeless image is typed only from an own entry of the image table, else stays application/octet-stream', async () => {
    host.realPaths.clear();
    await fc.assert(
      fc.asyncProperty(extensionArb, async (ext) => {
        const reader = createWorkspaceResourceReader('/ws', undefined);
        const dataUrl = await reader.readImage(`/ws/x.${ext}`);
        const lower = ext.toLowerCase();
        const expected = Object.hasOwn(IMAGE_TYPE_ORACLE, lower)
          ? IMAGE_TYPE_ORACLE[lower]
          : 'application/octet-stream';
        expect(dataUrl).toBe(`data:${expected};base64,AA==`);
      })
    );
  });

  it('for every workspace real path and resource real path, the resource is read iff its real path lies under the root code point for code point', async () => {
    await fc.assert(
      fc.asyncProperty(rootAndTargetArb, async ([rootSegments, targetSegments]) => {
        const realRoot = `/${rootSegments.join('/')}`;
        const realTarget = `/${targetSegments.join('/')}`;
        host.realPaths.clear();
        host.realPaths.set('/ws', realRoot);
        host.realPaths.set('/ws/link.css', realTarget);
        const reader = createWorkspaceResourceReader('/ws', undefined);
        const inside = startsWith(targetSegments, rootSegments);
        await expect(reader.readText('/ws/link.css')).resolves.toBe(inside ? 'CONTENT' : null);
        await expect(reader.readTextResource('/ws/link.css')).resolves.toEqual(
          inside ? { kind: 'loaded', content: 'CONTENT', totalSize: 7 } : { kind: 'unavailable' }
        );
      })
    );
  });
});
