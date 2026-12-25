import { LOCAL_HOST_REF } from '@emdash/core/primitives/host/api';
import { encodeResourceUri, hostFileRef, parseAbsolute } from '@emdash/core/primitives/path/api';
import { describe, expect, it, vi } from 'vitest';
import { createEditorWireController } from './wire-controller';

const uri = resourceUri('/repo/worktree/src/index.ts');

describe('createEditorWireController', () => {
  it('forwards buffer procedures to the crash-recovery store', async () => {
    const editorBuffer = {
      saveBuffer: vi.fn(async () => undefined),
      clearBuffer: vi.fn(async () => undefined),
      getBuffer: vi.fn(async () => ({ content: 'recovered', baseEtag: 'e1' })),
    };
    const controller = createEditorWireController({
      editorBuffer: editorBuffer as never,
      runtimes: { client: vi.fn() },
    });

    await controller.call('saveBuffer', { uri, content: 'draft', baseEtag: 'e1' });
    expect(editorBuffer.saveBuffer).toHaveBeenCalledWith(uri, 'draft', 'e1');

    await expect(controller.call('getBuffer', { uri })).resolves.toEqual({
      content: 'recovered',
      baseEtag: 'e1',
    });

    await controller.call('clearBuffer', { uri });
    expect(editorBuffer.clearBuffer).toHaveBeenCalledWith(uri);
  });
});

function resourceUri(path: string) {
  const parsed = parseAbsolute(path, { profile: { style: 'posix' } });
  if (!parsed.success) throw new Error(parsed.error.message);
  return encodeResourceUri(hostFileRef(LOCAL_HOST_REF, parsed.data));
}
