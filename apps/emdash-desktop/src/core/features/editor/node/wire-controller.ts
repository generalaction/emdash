import { createController, type Controller } from '@emdash/wire/rpc';
import { editorContract } from '../api';
import type { EditorBufferService } from './editor-buffer-service';
import { createEditorLspImpl, type EditorLspControllerOptions } from './lsp-controller';

export type CreateEditorWireControllerOptions = Readonly<{
  editorBuffer: EditorBufferService;
}> &
  EditorLspControllerOptions;

export function createEditorWireController(options: CreateEditorWireControllerOptions): Controller {
  return createController(editorContract, {
    lsp: createEditorLspImpl(options, editorContract.lsp),
    saveBuffer: ({ uri, content, baseEtag }) =>
      options.editorBuffer.saveBuffer(uri, content, baseEtag),
    getBuffer: ({ uri }) => options.editorBuffer.getBuffer(uri),
    retryFailedClears: () => options.editorBuffer.retryFailedClears(),
    clearBuffer: ({ uri }) => options.editorBuffer.clearBuffer(uri),
    listBuffers: ({ root }) => options.editorBuffer.listBuffers(root),
  });
}
