import { createStubLogger, deferred } from '@emdash/shared/testing';
import { describe, expect, it, vi } from 'vitest';
import type { ServerCapabilities } from 'vscode-languageserver-protocol';
import { LanguageServerSession, type LanguageServerTransport } from './server-session';

class TestServer implements LanguageServerTransport {
  readonly messages: Array<{ method: string; params: unknown }> = [];
  readonly notifications = new Set<(method: string, params: unknown) => void>();
  readonly closes = new Set<() => void>();
  capabilities: ServerCapabilities = {
    textDocumentSync: 2,
    hoverProvider: true,
    definitionProvider: true,
  };
  request = vi.fn(
    async (method: string, params: unknown, signal?: AbortSignal): Promise<unknown> => {
      signal?.throwIfAborted();
      this.messages.push({ method, params });
      return method === 'initialize' ? { capabilities: this.capabilities } : null;
    }
  );
  async notify(method: string, params: unknown): Promise<void> {
    this.messages.push({ method, params });
  }
  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.notifications.add(listener);
    return () => this.notifications.delete(listener);
  }
  onClose(listener: () => void): () => void {
    this.closes.add(listener);
    return () => this.closes.delete(listener);
  }
  dispose = vi.fn(async () => {});
  emit(method: string, params: unknown): void {
    for (const listener of this.notifications) listener(method, params);
  }
  crash(): void {
    for (const listener of this.closes) listener();
  }
}

const document = {
  uri: 'file:///workspace/src/a.ts',
  languageId: 'typescript',
  version: 1,
  text: 'export const value = 1;\n',
};

function fixture(platform: NodeJS.Platform = process.platform) {
  const servers: TestServer[] = [];
  const connect = vi.fn(async () => {
    const server = new TestServer();
    servers.push(server);
    return server;
  });
  const { logger, calls } = createStubLogger({ serverId: 'typescript' });
  const session = new LanguageServerSession(
    { rootUri: 'file:///workspace', connect, logger },
    platform === 'win32'
  );
  return { session, servers, connect, calls };
}

describe('language server session', () => {
  it('rolls back a delta when transport delivery fails', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot({ ...document, text: 'old' });
      const change = {
        uri: document.uri,
        baseVersion: 1,
        version: 2,
        edit: { start: 0, deleteCount: 3, text: 'new' },
      };
      vi.spyOn(servers[0], 'notify').mockRejectedValueOnce(new Error('delivery failed'));
      await expect(session.applyDocumentEdit(change)).rejects.toThrow('delivery failed');
      await session.applyDocumentEdit(change);
      await session.restartServer();
      expect(servers[1].messages.at(-1)?.params).toMatchObject({
        textDocument: { version: 2, text: 'new' },
      });
    } finally {
      await session.dispose();
    }
  });
  it('applies versioned edits and replays the resulting text on restart', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot({ ...document, text: 'a\r\n😀old' });
      await session.applyDocumentEdit({
        uri: document.uri,
        baseVersion: 1,
        version: 2,
        edit: { start: 5, deleteCount: 3, text: 'new' },
      });
      expect(servers[0].messages.at(-1)?.params).toEqual({
        textDocument: { uri: document.uri, version: 2 },
        contentChanges: [
          {
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
            text: 'new',
          },
        ],
      });
      await session.restartServer();
      expect(servers[1].messages.at(-1)?.params).toMatchObject({
        textDocument: { text: 'a\r\n😀new', version: 2 },
      });
    } finally {
      await session.dispose();
    }
  });
  it('rejects missing or mismatched edit bases without corrupting the document', async () => {
    const { session, servers } = fixture();
    const change = {
      uri: document.uri,
      baseVersion: 1,
      version: 2,
      edit: { start: 0, deleteCount: 0, text: 'prefix' },
    };
    try {
      await expect(session.applyDocumentEdit(change)).rejects.toThrow(/synchroniz/i);
      await session.setDocumentSnapshot({ ...document, version: 3 });
      await expect(session.applyDocumentEdit(change)).rejects.toThrow(/synchroniz/i);
      await session.restartServer();
      expect(servers[1].messages.at(-1)?.params).toMatchObject({
        textDocument: { text: document.text, version: 3 },
      });
    } finally {
      await session.dispose();
    }
  });
  it('expands patches for servers that require full-document synchronization', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot({ ...document, text: 'old' });
      servers[0].capabilities.textDocumentSync = 1;
      await session.applyDocumentEdit({
        uri: document.uri,
        baseVersion: 1,
        version: 2,
        edit: { start: 0, deleteCount: 3, text: 'new' },
      });
      expect(servers[0].messages.at(-1)?.params).toMatchObject({
        contentChanges: [{ text: 'new' }],
      });
    } finally {
      await session.dispose();
    }
  });
  it('initializes once before opening documents, including concurrent opens', async () => {
    const { session, servers, connect } = fixture();
    try {
      await Promise.all([
        session.setDocumentSnapshot(document),
        session.setDocumentSnapshot({ ...document, uri: 'file:///workspace/b.ts' }),
      ]);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(servers[0].messages.map((m) => m.method)).toEqual([
        'initialize',
        'initialized',
        'textDocument/didOpen',
        'textDocument/didOpen',
      ]);
      expect(servers[0].messages[0].params).toMatchObject({
        rootUri: 'file:///workspace',
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          workspace: { applyEdit: false },
        },
      });
    } finally {
      await session.dispose();
    }
  });

  it('treats repeated versions as idempotent and rejects a version with different text', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot(document);
      await session.setDocumentSnapshot(document);
      await expect(session.setDocumentSnapshot({ ...document, text: 'different' })).rejects.toThrow(
        /version/i
      );
      expect(servers[0].messages.filter((m) => m.method === 'textDocument/didOpen')).toHaveLength(
        1
      );
    } finally {
      await session.dispose();
    }
  });

  it('rejects old changes without corrupting the current document', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot({ ...document, version: 3 });
      await expect(session.setDocumentSnapshot(document)).rejects.toThrow(/version/i);
      expect(servers[0].messages.some((m) => m.method === 'textDocument/didChange')).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it('sends valid incremental replacements using the previous UTF-16 document range', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot({ ...document, text: 'a\r\n😀x' });
      await session.setDocumentSnapshot({ ...document, version: 2, text: 'replacement' });
      expect(servers[0].messages.at(-1)).toEqual({
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri: document.uri, version: 2 },
          contentChanges: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 1, character: 3 } },
              text: 'replacement',
            },
          ],
        },
      });
    } finally {
      await session.dispose();
    }
  });

  it('honors full synchronization and save options', async () => {
    const server = new TestServer();
    server.capabilities = { ...server.capabilities, textDocumentSync: 1 };
    const session = new LanguageServerSession({
      rootUri: 'file:///workspace',
      connect: async () => server,
    });
    try {
      await session.setDocumentSnapshot(document);
      await session.setDocumentSnapshot({ ...document, version: 2, text: 'new' });
      expect(server.messages.at(-1)).toMatchObject({
        params: { contentChanges: [{ text: 'new' }] },
      });
      await session.documentSaved(document.uri, document.text);
      expect(server.messages.some((m) => m.method === 'textDocument/didSave')).toBe(false);
    } finally {
      await session.dispose();
    }
  });

  it.each([true, false])(
    'notifies the saved snapshot without rolling back newer edits (includeText=%s)',
    async (includeText) => {
      const server = new TestServer();
      server.capabilities.textDocumentSync = { openClose: true, change: 2, save: { includeText } };
      const session = new LanguageServerSession({
        rootUri: 'file:///workspace',
        connect: async () => server,
      });
      try {
        await session.setDocumentSnapshot(document);
        await session.setDocumentSnapshot({ ...document, version: 2, text: 'newer unsaved' });
        await session.documentSaved(document.uri, document.text);
        expect(server.messages.at(-1)).toEqual({
          method: 'textDocument/didSave',
          params: {
            textDocument: { uri: document.uri },
            ...(includeText ? { text: document.text } : {}),
          },
        });
        await session.restartServer();
        expect(server.messages.at(-1)).toMatchObject({
          method: 'textDocument/didOpen',
          params: { textDocument: { version: 2, text: 'newer unsaved' } },
        });
      } finally {
        await session.dispose();
      }
    }
  );

  it('queries the synchronized version and forwards cancellation', async () => {
    const { session, servers } = fixture();
    try {
      const sync = session.setDocumentSnapshot(document);
      const abort = new AbortController();
      await session.query(
        'textDocument/hover',
        document.uri,
        1,
        { line: 0, character: 13 },
        abort.signal
      );
      await sync;
      expect(servers[0].messages.at(-2)?.method).toBe('textDocument/didOpen');
      expect(servers[0].request).toHaveBeenLastCalledWith(
        'textDocument/hover',
        {
          textDocument: { uri: document.uri },
          position: { line: 0, character: 13 },
        },
        abort.signal
      );
      await expect(
        session.query('textDocument/hover', document.uri, 2, { line: 0, character: 0 })
      ).rejects.toThrow(/version/i);
    } finally {
      await session.dispose();
    }
  });

  it.each([
    ['linux', document.uri, document.uri],
    ['win32', 'file:///C:/work/main.ts', 'file:///c%3A/work/main.ts'],
    ['linux', 'file:///app/(group)/@scope/main.ts', 'file:///app/%28group%29/%40scope/main.ts'],
  ] as const)(
    'delivers diagnostics for %s under the open URI %s',
    async (platform, uri, serverUri) => {
      const { session, servers, calls } = fixture(platform);
      try {
        await session.setDocumentSnapshot({ ...document, uri, version: 2 });
        const diagnostic = {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          message: 'error',
        };
        servers[0].emit('textDocument/publishDiagnostics', {
          uri: serverUri,
          version: 2,
          diagnostics: [diagnostic],
        });
        expect(session.current.diagnostics).toEqual([
          { uri, version: 2, diagnostics: [diagnostic] },
        ]);
        servers[0].emit('textDocument/publishDiagnostics', {
          uri: serverUri,
          version: 1,
          diagnostics: [],
        });
        expect(session.current.diagnostics[0].diagnostics).toHaveLength(1);
        servers[0].emit('textDocument/publishDiagnostics', { uri: serverUri, diagnostics: [] });
        expect(session.current.diagnostics).toEqual([{ uri, diagnostics: [] }]);
        await session.closeDocument(uri);
        expect(session.current.diagnostics).toEqual([]);
        expect(servers[0].messages.at(-1)?.method).toBe('textDocument/didClose');
        expect(calls).toEqual([]);
        servers[0].emit('textDocument/publishDiagnostics', { uri: serverUri, diagnostics: [] });
        expect(session.current.diagnostics).toEqual([]);
        expect(calls).toEqual([
          expect.objectContaining({
            level: 'debug',
            fields: { uri: serverUri, serverId: 'typescript' },
          }),
        ]);
      } finally {
        await session.dispose();
      }
    }
  );

  it('reopens unsaved documents in a fresh generation after a crash', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot(document);
      const generation = session.current.generation;
      servers[0].crash();
      expect(session.current.phase).toBe('failed');
      await session.restartServer();
      expect(session.current.generation).not.toBe(generation);
      expect(servers[1].messages.at(-1)).toEqual({
        method: 'textDocument/didOpen',
        params: { textDocument: document },
      });
      servers[0].emit('textDocument/publishDiagnostics', {
        uri: document.uri,
        diagnostics: [{ message: 'late' }],
      });
      expect(session.current.diagnostics).toEqual([]);
    } finally {
      await session.dispose();
    }
  });

  it('does not leak a process whose connection completes after disposal', async () => {
    let resolve!: (server: TestServer) => void;
    const server = new TestServer();
    const session = new LanguageServerSession({
      rootUri: 'file:///workspace',
      connect: () =>
        new Promise((r) => {
          resolve = r;
        }),
    });
    const start = session.start();
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    const disposed = session.dispose();
    resolve(server);
    await expect(start).rejects.toThrow(/disposed/i);
    await disposed;
    expect(server.dispose).toHaveBeenCalled();
  });

  it('shuts down once and cannot be reopened after disposal', async () => {
    const { session, servers } = fixture();
    await session.setDocumentSnapshot(document);
    await session.dispose();
    await session.dispose();
    expect(servers[0].messages.slice(-2).map((m) => m.method)).toEqual(['shutdown', 'exit']);
    expect(servers[0].dispose).toHaveBeenCalledTimes(1);
    await expect(session.setDocumentSnapshot(document)).rejects.toThrow(/disposed/i);
  });

  it('uses the opened URI for didSave, query, didClose, and clearing diagnostics when given a differently spelled equivalent URI', async () => {
    const server = new TestServer();
    server.capabilities = {
      textDocumentSync: { change: 2, save: { includeText: true } },
      hoverProvider: true,
    };
    const session = new LanguageServerSession(
      {
        rootUri: 'file:///C:/workspace',
        connect: async () => server,
      },
      true
    );
    const openedUri = 'file:///C:/workspace/a.ts';
    const altUri = 'file:///c%3A/workspace/a.ts';
    try {
      await session.setDocumentSnapshot({
        uri: openedUri,
        languageId: 'typescript',
        version: 1,
        text: 'const x = 1;\n',
      });
      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        message: 'Unused',
      };
      server.emit('textDocument/publishDiagnostics', {
        uri: altUri,
        version: 1,
        diagnostics: [diagnostic],
      });
      expect(session.current.diagnostics).toEqual([
        { uri: openedUri, version: 1, diagnostics: [diagnostic] },
      ]);

      await session.query('textDocument/hover', altUri, 1, { line: 0, character: 0 });
      expect(server.messages.at(-1)).toEqual({
        method: 'textDocument/hover',
        params: { textDocument: { uri: openedUri }, position: { line: 0, character: 0 } },
      });

      await session.documentSaved(altUri, 'const x = 1;\n');
      expect(server.messages.at(-1)).toEqual({
        method: 'textDocument/didSave',
        params: { textDocument: { uri: openedUri }, text: 'const x = 1;\n' },
      });

      await session.closeDocument(altUri);
      expect(session.current.diagnostics).toEqual([]);
      expect(server.messages.at(-1)).toEqual({
        method: 'textDocument/didClose',
        params: { textDocument: { uri: openedUri } },
      });
    } finally {
      await session.dispose();
    }
  });
});

describe('language session races', () => {
  it('retains diagnostics published while didOpen is being delivered', async () => {
    const server = new TestServer();
    const notify = server.notify.bind(server);
    server.notify = async (method, params) => {
      await notify(method, params);
      if (method === 'textDocument/didOpen')
        server.emit('textDocument/publishDiagnostics', {
          uri: document.uri,
          version: 1,
          diagnostics: [
            {
              message: 'Immediate diagnostic',
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            },
          ],
        });
    };
    const session = new LanguageServerSession({
      rootUri: 'file:///workspace',
      connect: async () => server,
    });
    try {
      await session.setDocumentSnapshot(document);
      expect(session.current.diagnostics[0]?.diagnostics[0].message).toBe('Immediate diagnostic');
    } finally {
      await session.dispose();
    }
  });

  it('rejects late query responses after the process exits, before another generation starts', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot(document);
      const response = deferred<unknown>();
      servers[0].request.mockImplementationOnce(() => response.promise);
      const query = session.query('textDocument/hover', document.uri, 1, { line: 0, character: 0 });
      await vi.waitFor(() => expect(servers[0].request).toHaveBeenCalledTimes(2));
      servers[0].crash();
      response.resolve({ contents: 'stale' });
      await expect(query).rejects.toThrow(/generation|disconnect/i);
    } finally {
      await session.dispose();
    }
  });

  it('rejects late query responses after a newer document version arrives', async () => {
    const { session, servers } = fixture();
    try {
      await session.setDocumentSnapshot(document);
      const response = deferred<unknown>();
      servers[0].request.mockImplementationOnce(() => response.promise);
      const query = session.query('textDocument/hover', document.uri, 1, { line: 0, character: 0 });
      await vi.waitFor(() => expect(servers[0].request).toHaveBeenCalledTimes(2));
      await session.setDocumentSnapshot({ ...document, version: 2, text: 'new text' });
      response.resolve({ contents: 'stale' });
      await expect(query).rejects.toThrow(/version/i);
    } finally {
      await session.dispose();
    }
  });

  it('retries initialization after a failed launch without retaining the failed transport', async () => {
    const server = new TestServer();
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error('missing executable'))
      .mockResolvedValue(server);
    const session = new LanguageServerSession({ rootUri: 'file:///workspace', connect });
    try {
      await expect(session.start()).rejects.toThrow('missing executable');
      expect(session.current.phase).toBe('failed');
      await session.restartServer();
      expect(session.current.phase).toBe('ready');
      expect(connect).toHaveBeenCalledTimes(2);
    } finally {
      await session.dispose();
    }
  });
});
