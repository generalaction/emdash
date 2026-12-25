import type { Terminal } from '@xterm/xterm';

// xterm 6 has no public API for cell metrics: they are on its internal render service, which is
// not in the TypeScript types. Check this file whenever xterm is upgraded.
interface XtermCellDimensions {
  css: { cell: { width: number; height: number } };
}

interface XtermInternals {
  _core?: {
    _renderService?: { dimensions?: XtermCellDimensions };
    renderService?: { dimensions?: XtermCellDimensions };
  };
}

export function getCellMetrics(terminal: Terminal): { width: number; height: number } | null {
  const core = (terminal as unknown as XtermInternals)._core;
  const dimensions = core?._renderService?.dimensions ?? core?.renderService?.dimensions;
  if (dimensions?.css?.cell?.width && dimensions.css.cell.height) {
    return { width: dimensions.css.cell.width, height: dimensions.css.cell.height };
  }
  return null;
}
