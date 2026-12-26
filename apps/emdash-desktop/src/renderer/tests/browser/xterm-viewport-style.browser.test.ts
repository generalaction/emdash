import '@renderer/index.css';
import { expect, it } from 'vitest';

it('keeps the xterm viewport background transparent', () => {
  const terminal = document.createElement('div');
  terminal.className = 'xterm';
  const viewport = document.createElement('div');
  viewport.className = 'xterm-viewport';
  terminal.append(viewport);
  document.body.append(terminal);

  try {
    expect(getComputedStyle(viewport).backgroundColor).toBe('rgba(0, 0, 0, 0)');
  } finally {
    terminal.remove();
  }
});
