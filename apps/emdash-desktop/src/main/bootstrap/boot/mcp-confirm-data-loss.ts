import { BrowserWindow, dialog, type MessageBoxOptions } from 'electron';
import type { ConfirmDataLoss } from '@core/features/mcp/node/server/dependencies';

/**
 * Native confirmation for MCP deletes that would lose work. It runs in main and
 * answers only to a click in Emdash's window, so an agent holding the MCP token
 * cannot approve its own destructive request.
 */
export function createConfirmDataLoss(): ConfirmDataLoss {
  return async ({ taskName, reason, deleteBranch }) => {
    const options: MessageBoxOptions = {
      type: 'warning',
      title: 'Delete task?',
      message: `An agent using the Emdash MCP server wants to delete the task “${taskName}”.`,
      detail:
        `${reason}\n\nThis removes the task worktree` +
        `${deleteBranch ? ' and its local branch' : ''} and cannot be undone.`,
      buttons: ['Cancel', 'Delete task'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const { response } = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options);
    return response === 1;
  };
}
