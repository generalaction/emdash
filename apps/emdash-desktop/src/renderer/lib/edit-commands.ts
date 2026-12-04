import { monacoBootstrap } from '@core/features/editor/browser/monaco/monaco-bootstrap';

export type EditCommand = 'undo' | 'redo';

type MonacoEditors = {
  editor: {
    getEditors(): Array<{
      hasTextFocus(): boolean;
      trigger(source: string, handlerId: string, payload: unknown): void;
    }>;
  };
};
type HistoryEditor = { commands: Record<EditCommand, () => boolean> };

/** The Edit menu's Undo or Redo, for the desktop host's menu events; null for any other event. */
export function editCommandForHostEvent(event: { type: string }): EditCommand | null {
  if (event.type === 'menu-undo') return 'undo';
  if (event.type === 'menu-redo') return 'redo';
  return null;
}

/**
 * Runs Undo or Redo on whatever has focus, one step: the focused code editor's own history, a
 * prompt editor's history (ProseMirror; the browser's undo does not know its edits), or the
 * browser's undo in any other field. A terminal pane gets nothing. Returns whether it ran.
 */
export function runEditCommand(
  command: EditCommand,
  doc: Document = document,
  monaco: MonacoEditors | null = monacoBootstrap.getMonaco()
): boolean {
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || active.closest('.xterm')) return false;
  const code = monaco?.editor.getEditors().find((editor) => editor.hasTextFocus());
  if (code) {
    code.trigger('menu', command, null);
    return true;
  }
  const prose = active.closest<HTMLElement & { editor?: HistoryEditor }>('.ProseMirror');
  if (prose?.editor) return prose.editor.commands[command]();
  return doc.execCommand(command);
}
