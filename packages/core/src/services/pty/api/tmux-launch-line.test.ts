/**
 * Examples (not properties) for the tmux launch line. Each pins one past fix; the line does not
 * depend on the task environment, so a generator adds nothing.
 *   c00dfe8a74  (#2012) the tmux line used bash syntax and failed under a fish login shell
 *   0fef88d3be  (#2001) scrolling did not work inside tmux (mouse mode off)
 *   8379bfdac0  (#2495) tmux mangled multibyte glyphs without UTF-8 mode (`-u`)
 */
import { describe, expect, it } from 'vitest';
import { resolveLocalPtySpawn } from './local-spawn';
import { buildTmuxShellLine } from './tmux-commands';

describe('tmux launch line', () => {
  const launch = buildTmuxShellLine('task', { command: 'agent', args: ['run'] }, { A: '1' });

  it('runs under /bin/sh whatever the login shell is', () => {
    const spawn = resolveLocalPtySpawn({
      intent: {
        kind: 'run-command',
        cwd: '/repo',
        command: { kind: 'argv', command: 'agent', args: ['run'] },
        tmux: { name: 'task' },
      },
      platform: 'linux',
      env: { A: '1', SHELL: '/usr/bin/fish' },
    });
    expect(spawn.invocation).toMatchObject({ kind: 'argv', executable: '/bin/sh' });
    expect(launch.shellLine.startsWith('/bin/sh -c ')).toBe(true);
  });

  it('turns the mouse on so the pane scrolls', () => {
    expect(launch.shellLine).toContain('mouse on');
  });

  it('starts and attaches tmux in UTF-8 mode', () => {
    expect(launch.shellLine).toContain('tmux -u new-session');
    expect(launch.shellLine).toContain('tmux -u attach-session');
  });
});
