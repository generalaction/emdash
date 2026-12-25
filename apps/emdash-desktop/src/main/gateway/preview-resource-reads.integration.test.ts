// @vitest-environment jsdom
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { encodeResourceUri, hostFileRef, parseAbsolute } from '@emdash/core/primitives/path/api';
import { filesContract } from '@emdash/core/runtimes/files/api';
import { createFilesController, FilesRuntime } from '@emdash/core/runtimes/files/node';
import type { IWatchService } from '@emdash/core/services/fs-watch/api';
import { ok } from '@emdash/shared';
import {
  client,
  connect,
  encodeTopic,
  memoryTransportPair,
  serve,
  streamTransport,
} from '@emdash/wire/rpc';
import { render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createWorkspaceResourceReader } from '@core/features/editor/api/browser/renderers/workspace-resource-read';
import {
  buildHtmlPreview,
  MAX_HTML_PREVIEW_RESOURCE_BYTES,
} from '@core/features/editor/contributions/browser/renderers/html-renderer';
import { filesWireContract } from '@core/features/files/api';
import type { FilesClient } from '@core/features/files/api/browser/client';
import {
  MAX_IMAGE_PREVIEW_BYTES,
  readImageFile,
} from '@core/features/files/api/browser/file-content';
import { createFilesWireController } from '@core/features/files/node/wire-controller';
import { DiffContentPreview } from '@core/features/source-control/browser/diff-view/main-panel/diff-file-renderer';
import { hostFileRefFromNativePath } from '@core/primitives/desktop-runtime/api';

// The renderer's files client, served by the real desktop wire controller and files runtime.
const filesClient = vi.hoisted(() => ({ current: null as unknown, failRealPath: 0 }));
vi.mock('@core/features/files/api/browser/client', () => ({
  getFilesClient: async () => filesClient.current,
}));
// The diff preview's context: its workspace is the test project.
const workspace = vi.hoisted(() => ({ path: '', sshConnectionId: undefined }));
vi.mock('@core/features/workbench/api/browser/task-composition-context', () => ({
  useWorkspace: () => workspace,
  useWorkspaceId: () => 'workspace',
  useTaskComposition: () => ({}),
}));
vi.mock('@core/primitives/workbench-shell/browser/tabs/pane-context', () => ({
  usePaneContext: () => ({ pane: { open: () => {} } }),
}));
vi.mock('@core/features/editor/contributions/browser/monaco/sticky-diff-editor', () => ({
  StickyDiffEditor: () => null,
}));

const SECRET = 'OUTSIDE-SECRET-MARKER';
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

let base: string;
let project: string;
let wireController: ReturnType<typeof createFilesWireController>;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'emdash-preview-reads-')));
  project = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  await mkdir(path.join(outside, 'dir'), { recursive: true });
  await mkdir(path.join(project, 'real'), { recursive: true });
  await writeFile(path.join(outside, 'secret.css'), `/* ${SECRET} */`);
  await writeFile(path.join(outside, 'secret.png'), SECRET);
  await writeFile(path.join(outside, 'dir', 'x.css'), `/* ${SECRET} dir */`);
  await writeFile(path.join(project, 'local.css'), 'h1{color:red}');
  await writeFile(path.join(project, 'local.js'), 'window.localScript = true;');
  await writeFile(path.join(project, 'dot.png'), Buffer.from(PNG_1PX, 'base64'));
  await writeFile(path.join(project, 'real', 'style.css'), 'h2{color:green}');
  await symlink(path.join(outside, 'secret.css'), path.join(project, 'leak.css'));
  await symlink(path.join(outside, 'secret.png'), path.join(project, 'leak.png'));
  await symlink(outside, path.join(project, 'assets'), 'dir');
  await symlink('chain2.css', path.join(project, 'chain.css'));
  await symlink(path.join(outside, 'secret.css'), path.join(project, 'chain2.css'));
  await symlink(path.join('real', 'style.css'), path.join(project, 'inside-link.css'));
  await symlink(project, path.join(base, 'project-link'), 'dir');
  await writeFile(path.join(project, 'real', 'blob'), Buffer.from(PNG_1PX, 'base64'));
  await symlink(path.join(project, 'real', 'blob'), path.join(project, 'logo.png'));
  for (const name of ['x.constructor', 'x.__proto__']) {
    await writeFile(path.join(project, name), Buffer.from(PNG_1PX, 'base64'));
  }

  // Directories whose names differ from the workspace's only in Unicode form or by a
  // compatibility character: distinct directories on disk.
  const composed = path.join(base, 'caf\u00e9');
  const decomposed = path.join(base, 'cafe\u0301');
  await mkdir(path.join(composed, 'sub'), { recursive: true });
  await mkdir(path.join(decomposed, 'other'), { recursive: true });
  await writeFile(path.join(composed, 'own.css'), 'p{color:blue}');
  await writeFile(path.join(decomposed, 'other', 'secret.css'), `/* ${SECRET} nfd */`);
  await symlink(path.join(decomposed, 'other', 'secret.css'), path.join(composed, 'other.css'));
  await symlink(path.join(decomposed, 'other', 'secret.css'), path.join(composed, 'sub', 'o.css'));
  const asciiK = path.join(base, 'Kproj');
  const kelvin = path.join(base, '\u212Aproj');
  await mkdir(asciiK, { recursive: true });
  await mkdir(path.join(kelvin, 'other'), { recursive: true });
  await writeFile(path.join(kelvin, 'other', 'secret.css'), `/* ${SECRET} kelvin */`);
  await symlink(path.join(kelvin, 'other', 'secret.css'), path.join(asciiK, 'other.css'));

  const runtime = new FilesRuntime({ watcher: new NoopWatcher(), idleTtlMs: 10_000 });
  const runtimePair = memoryTransportPair();
  const runtimeController = createFilesController(runtime);
  const stopRuntime = serve(runtimePair.right, runtimeController);
  const hostClient = { files: client(filesContract, connect(runtimePair.left)) };
  wireController = createFilesWireController({
    runtimes: { client: async () => ok(hostClient as never) },
  });
  const rendererPair = memoryTransportPair();
  const stopWire = serve(rendererPair.right, wireController);
  const rendererClient = client(filesWireContract, connect(rendererPair.left)) as FilesClient;
  filesClient.current = {
    ...rendererClient,
    fs: {
      ...rendererClient.fs,
      realPath: async (input: { uri: string }) => {
        if (filesClient.failRealPath > 0) {
          filesClient.failRealPath -= 1;
          return { success: false, error: { type: 'io', path: input.uri, message: 'unavailable' } };
        }
        return rendererClient.fs.realPath(input as never);
      },
    },
  };
  cleanups.push(stopWire, stopRuntime, async () => {
    await runtimeController.dispose?.();
    await runtime.dispose();
    await rm(base, { recursive: true, force: true });
  });
});

afterAll(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function readText(
  reader: ReturnType<typeof createWorkspaceResourceReader>,
  filePath: string
): Promise<string | null> {
  const resource = await reader.readTextResource(filePath);
  return resource.kind === 'loaded' ? resource.content : null;
}

describe('workspace resource reader against the files runtime', () => {
  it('reads regular files and symlinks that stay inside the workspace', async () => {
    const reader = createWorkspaceResourceReader(project, undefined);
    await expect(readText(reader, path.join(project, 'local.css'))).resolves.toBe('h1{color:red}');
    await expect(readText(reader, path.join(project, 'inside-link.css'))).resolves.toBe(
      'h2{color:green}'
    );
    await expect(reader.readImage(path.join(project, 'dot.png'))).resolves.toBe(
      `data:image/png;base64,${PNG_1PX}`
    );
  });

  it('reads an image larger than the 200 KiB text read default in full', async () => {
    const file = path.join(project, 'screenshot.png');
    const bytes = Buffer.alloc(1024 * 1024, Buffer.from(PNG_1PX, 'base64'));
    await writeFile(file, bytes);

    // The editor's image tab and the image diff call readImageFile directly.
    await expect(readImageFile(hostFileRefFromNativePath(file))).resolves.toMatchObject({
      success: true,
      data: { size: bytes.length, truncated: false },
    });
    const url = await createWorkspaceResourceReader(project, undefined).readImage(file);
    const [header, payload = ''] = (url ?? '').split(',');
    expect(header).toBe('data:image/png;base64');
    expect(Buffer.from(payload, 'base64').equals(bytes)).toBe(true);
  });

  it('treats an image one byte over the image read limit as too large', async () => {
    const file = path.join(project, 'oversized.png');
    await writeFile(file, Buffer.alloc(MAX_IMAGE_PREVIEW_BYTES + 1));

    await expect(readImageFile(hostFileRefFromNativePath(file))).resolves.toMatchObject({
      success: true,
      data: { size: MAX_IMAGE_PREVIEW_BYTES + 1, truncated: true },
    });
    const reader = createWorkspaceResourceReader(project, undefined);
    await expect(reader.readImage(file)).resolves.toBeNull();
  });

  it('treats files that resolve outside the workspace as unreadable', async () => {
    const reader = createWorkspaceResourceReader(project, undefined);
    await expect(readText(reader, path.join(project, 'leak.css'))).resolves.toBeNull();
    await expect(
      readText(reader, path.join(project, 'assets', 'dir', 'x.css'))
    ).resolves.toBeNull();
    await expect(readText(reader, path.join(project, 'chain.css'))).resolves.toBeNull();
    await expect(reader.readImage(path.join(project, 'leak.png'))).resolves.toBeNull();
    await expect(readText(reader, path.join(project, 'missing.css'))).resolves.toBeNull();
  });

  it('accepts a workspace root that is itself reached through a symlink', async () => {
    const linkedRoot = path.join(base, 'project-link');
    const reader = createWorkspaceResourceReader(linkedRoot, undefined);
    await expect(readText(reader, path.join(linkedRoot, 'local.css'))).resolves.toBe(
      'h1{color:red}'
    );
    await expect(readText(reader, path.join(linkedRoot, 'inside-link.css'))).resolves.toBe(
      'h2{color:green}'
    );
    await expect(readText(reader, path.join(linkedRoot, 'leak.css'))).resolves.toBeNull();
  });
});

describe('workspace resource reader edge cases', () => {
  it('compares real paths exactly, without folding Unicode forms', async () => {
    const composed = path.join(base, 'caf\u00e9');
    const reader = createWorkspaceResourceReader(composed, undefined);
    await expect(readText(reader, path.join(composed, 'own.css'))).resolves.toBe('p{color:blue}');
    await expect(readText(reader, path.join(composed, 'other.css'))).resolves.toBeNull();
    await expect(readText(reader, path.join(composed, 'sub', 'o.css'))).resolves.toBeNull();
    const { html: output } = await buildHtmlPreview(
      '<html><head><link id="x" rel="stylesheet" href="sub/o.css"></head></html>',
      path.join(composed, 'index.html'),
      composed,
      undefined
    );
    expect(output).not.toContain(SECRET);

    const asciiK = path.join(base, 'Kproj');
    const kReader = createWorkspaceResourceReader(asciiK, undefined);
    await expect(readText(kReader, path.join(asciiK, 'other.css'))).resolves.toBeNull();
  });

  it('retries the workspace root after a failed lookup', async () => {
    const reader = createWorkspaceResourceReader(project, undefined);
    filesClient.failRealPath = 1;
    await expect(readText(reader, path.join(project, 'local.css'))).resolves.toBeNull();
    await expect(readText(reader, path.join(project, 'local.css'))).resolves.toBe('h1{color:red}');
  });

  it('reads an unparseable path as unreadable instead of throwing', async () => {
    const reader = createWorkspaceResourceReader(project, undefined);
    await expect(readText(reader, `${project}/local.css\0`)).resolves.toBeNull();
    await expect(reader.readImage(`${project}/dot.png\0`)).resolves.toBeNull();
    const broken = createWorkspaceResourceReader(`${project}\0`, undefined);
    await expect(readText(broken, path.join(project, 'local.css'))).resolves.toBeNull();
  });

  it("types an image by the document's name when the target's name has no image type", async () => {
    const reader = createWorkspaceResourceReader(project, undefined);
    await expect(reader.readImage(path.join(project, 'logo.png'))).resolves.toBe(
      `data:image/png;base64,${PNG_1PX}`
    );
    for (const name of ['x.constructor', 'x.__proto__']) {
      await expect(reader.readImage(path.join(project, name))).resolves.toBe(
        `data:application/octet-stream;base64,${PNG_1PX}`
      );
    }
  });
});

describe('diff view Markdown preview', () => {
  it('shows local images and leaves outside ones unread', async () => {
    workspace.path = project;
    const markdown = '![outside](leak.png)\n\n![local](dot.png)\n';
    const handle = { getText: () => markdown, onDidChange: () => () => {} };
    const side = {
      kind: 'facet',
      facet: { kind: 'disk' },
      entry: { status: { kind: 'ready' }, handleFor: () => handle },
    };
    render(
      createElement(DiffContentPreview, {
        tab: { path: 'README.md', status: 'modified' } as never,
        side: side as never,
        previewKind: 'markdown',
      })
    );
    await waitFor(() =>
      expect(screen.getByAltText('local').getAttribute('src')).toBe(
        `data:image/png;base64,${PNG_1PX}`
      )
    );
    await waitFor(() => expect(screen.queryByAltText('outside')).toBeNull());
    expect(document.body.innerHTML).not.toContain(Buffer.from(SECRET).toString('base64'));
  });
});

describe('HTML preview resource inlining', () => {
  it('inlines local resources and leaves outside ones unread', async () => {
    const html = [
      '<html><head>',
      '<link id="local" rel="stylesheet" href="local.css">',
      '<link id="inside" rel="stylesheet" href="inside-link.css">',
      '<link id="leak" rel="stylesheet" href="leak.css">',
      '<link id="dir" rel="stylesheet" href="assets/dir/x.css">',
      '<link id="chain" rel="stylesheet" href="chain.css">',
      '<script id="script" src="local.js"></script>',
      '</head><body><img id="dot" src="dot.png"><img id="leakimg" src="leak.png"></body></html>',
    ].join('');
    const { html: output } = await buildHtmlPreview(
      html,
      path.join(project, 'index.html'),
      project,
      undefined
    );
    const doc = new DOMParser().parseFromString(output, 'text/html');
    const attr = (id: string, name: string) => doc.getElementById(id)?.getAttribute(name) ?? '';

    expect(decodeDataUrl(attr('local', 'href'))).toBe('h1{color:red}');
    expect(decodeDataUrl(attr('inside', 'href'))).toBe('h2{color:green}');
    expect(decodeDataUrl(attr('script', 'src'))).toBe('window.localScript = true;');
    expect(attr('dot', 'src')).toBe(`data:image/png;base64,${PNG_1PX}`);
    expect(attr('leak', 'href')).toBe('leak.css');
    expect(attr('dir', 'href')).toBe('assets/dir/x.css');
    expect(attr('chain', 'href')).toBe('chain.css');
    expect(attr('leakimg', 'src')).toBe('leak.png');
    const decoded = [...doc.querySelectorAll('[href], [src]')]
      .map((el) => decodeDataUrl(el.getAttribute('href') ?? el.getAttribute('src') ?? ''))
      .join('\n');
    expect(`${output}\n${decoded}`).not.toContain(SECRET);
  });

  it('reads a backslash-heavy 2 MiB file over streamTransport and rejects one byte over the limit', async () => {
    const exactFile = path.join(project, 'bundle-2mib.js');
    const oversizedFile = path.join(project, 'bundle-over.js');
    const exactContent = '\\'.repeat(MAX_HTML_PREVIEW_RESOURCE_BYTES);
    await writeFile(exactFile, exactContent, 'utf8');
    await writeFile(oversizedFile, `${exactContent}x`, 'utf8');

    const runtime = new FilesRuntime({ watcher: new NoopWatcher(), idleTtlMs: 10_000 });
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const clientTransport = streamTransport(serverToClient, clientToServer);
    const serverTransport = streamTransport(clientToServer, serverToClient);
    const controller = createFilesController(runtime);
    const stop = serve(serverTransport, controller);
    const hostClient = { files: client(filesContract, connect(clientTransport)) };
    const streamedWireController = createFilesWireController({
      runtimes: { client: async () => ok(hostClient as never) },
    });
    const rendererPair = memoryTransportPair();
    const stopWire = serve(rendererPair.right, streamedWireController);
    const previousClient = filesClient.current;
    filesClient.current = client(filesWireContract, connect(rendererPair.left)) as FilesClient;

    try {
      const reader = createWorkspaceResourceReader(project, undefined);
      await expect(
        reader.readTextResource(exactFile, { maxBytes: MAX_HTML_PREVIEW_RESOURCE_BYTES })
      ).resolves.toEqual({
        kind: 'loaded',
        content: exactContent,
        totalSize: MAX_HTML_PREVIEW_RESOURCE_BYTES,
      });
      await expect(
        reader.readTextResource(oversizedFile, { maxBytes: MAX_HTML_PREVIEW_RESOURCE_BYTES })
      ).resolves.toEqual({
        kind: 'too-large',
        totalSize: MAX_HTML_PREVIEW_RESOURCE_BYTES + 1,
      });
    } finally {
      filesClient.current = previousClient;
      stopWire();
      stop();
      await streamedWireController.dispose?.();
      await controller.dispose?.();
      clientTransport.close?.();
      serverTransport.close?.();
      clientToServer.destroy();
      serverToClient.destroy();
      await runtime.dispose();
    }
  });
});

describe('user-opened files', () => {
  it('still follow a symlink out of the workspace in the editor content model', async () => {
    const key = { uri: localUri(path.join(project, 'leak.css')), source: 'disk' as const };
    const lease = wireController.acquireLive(
      encodeTopic(filesWireContract.content.states.content.id, key)
    );
    try {
      const source = await lease?.ready();
      if (!source) throw new Error('Expected a live content source');
      await expect(source.snapshot()).resolves.toMatchObject({
        data: { kind: 'text', content: `/* ${SECRET} */` },
      });
    } finally {
      await lease?.release();
    }
  });
});

function decodeDataUrl(url: string): string {
  const match = /^data:[^,]*;base64,(.*)$/u.exec(url);
  return match ? Buffer.from(match[1] ?? '', 'base64').toString('utf8') : url;
}

function localUri(nativePath: string) {
  const parsed = parseAbsolute(nativePath, {
    profile: { style: path.sep === '\\' ? 'win32' : 'posix', unicodeNormalization: 'preserve' },
  });
  if (!parsed.success) throw new Error(parsed.error.message);
  return encodeResourceUri(hostFileRef(LOCAL_HOST_REF, parsed.data));
}

class NoopWatcher implements IWatchService {
  watch() {
    return { ready: async () => ok(undefined), release: async () => {} };
  }

  async dispose(): Promise<void> {}
}
