import type { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { getCellMetrics } from '@core/features/terminals/api/browser/pty/xterm-cell-metrics';

const terminalWith = (width: number, height: number) =>
  ({
    _core: { _renderService: { dimensions: { css: { cell: { width, height } } } } },
  }) as unknown as Terminal;

describe('getCellMetrics', () => {
  it('reads the cell size from the internal render service', () => {
    expect(getCellMetrics(terminalWith(8.4, 17))).toEqual({ width: 8.4, height: 17 });
  });

  it('has no metrics before the terminal is measured', () => {
    expect(getCellMetrics(terminalWith(0, 0))).toBeNull();
    expect(getCellMetrics({} as Terminal)).toBeNull();
  });
});
