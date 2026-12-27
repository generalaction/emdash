import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { IExecutionContext } from '#primitives/exec/api';
import { findTmuxSessionNamesByIdentity, resolveTmuxSession } from './tmux';
import { buildTmuxShellLine, killTmuxSession, listTmuxSessions } from './tmux-commands';
import { makeTmuxSessionName } from './tmux-identity';

const execFileAsync = promisify(execFile);
const hasTmux = process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0;

// tmux decides from these three variables whether its client prints UTF-8.
const LOCALE_KEYS = ['LANG', 'LC_ALL', 'LC_CTYPE'];
const LOCALES: Array<[string, Record<string, string>]> = [
  ['LANG=C', { LANG: 'C' }],
  ['LC_ALL=C', { LC_ALL: 'C' }],
  ['LC_ALL=POSIX over a UTF-8 LANG', { LANG: 'C.UTF-8', LC_ALL: 'POSIX' }],
  ['no locale', {}],
  ['LANG=C.UTF-8', { LANG: 'C.UTF-8' }],
];

describe.skipIf(!hasTmux)('tmux sessions in a non-UTF-8 locale', () => {
  it.each(LOCALES)('lists, finds and kills sessions with %s', async (_name, locale) => {
    const fixture = await createFixture(locale);
    try {
      const ascii = { identity: 'project:task:ascii', label: 'fix-login' };
      const unicode = { identity: 'project:task:unicode', label: 'Café 日本語' };
      const asciiName = makeTmuxSessionName(ascii.identity, ascii.label);
      const unicodeName = makeTmuxSessionName(unicode.identity, unicode.label);
      expect(unicodeName).toMatch(/^café-日本語-[a-f0-9]{10}$/u);

      await fixture.launch(asciiName, ascii.identity);
      await fixture.launch(unicodeName, unicode.identity);
      // Sessions Emdash must leave alone: a name that only starts like ours, and a user's own.
      await fixture.tmux(['new-session', '-d', '-s', `${unicodeName}-sibling`, 'sleep 300']);
      await fixture.tmux(['new-session', '-d', '-s', 'user session', 'sleep 300']);

      const listed = await listTmuxSessions(fixture.ctx);
      expect(listed.map(({ name, identity }) => ({ name, identity }))).toEqual(
        expect.arrayContaining([
          { name: asciiName, identity: ascii.identity },
          { name: unicodeName, identity: unicode.identity },
          { name: `${unicodeName}-sibling`, identity: null },
          { name: 'user session', identity: null },
        ])
      );
      expect(listed).toHaveLength(4);
      for (const session of listed) expect(session.activity).toBeGreaterThan(0);

      await expect(resolveTmuxSession(fixture.ctx, unicode)).resolves.toEqual({
        name: unicodeName,
        exists: true,
        writeIdentity: true,
      });

      // After a rename only the stored identity leads back to the session.
      await fixture.tmux(['rename-session', '-t', `=${asciiName}`, 'renommé']);
      const found = await findTmuxSessionNamesByIdentity(fixture.ctx, [
        ascii.identity,
        unicode.identity,
      ]);
      expect(found).toEqual(
        new Map([
          [ascii.identity, 'renommé'],
          [unicode.identity, unicodeName],
        ])
      );

      const errors: unknown[] = [];
      for (const name of found.values()) {
        await killTmuxSession(fixture.ctx, name, (error) => errors.push(error));
      }
      expect(errors).toEqual([]);
      expect((await listTmuxSessions(fixture.ctx)).map((session) => session.name).sort()).toEqual(
        [`${unicodeName}-sibling`, 'user session'].sort()
      );
    } finally {
      await fixture.dispose();
    }
  });
});

async function createFixture(locale: Record<string, string>) {
  // Keep the socket path short enough for macOS's Unix socket limit.
  const directory = await mkdtemp('/tmp/emdash-tmux-locale-');
  // Without TMUX, TMUX_TMPDIR selects a private server even when run inside tmux.
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && entry[0] !== 'TMUX' && !LOCALE_KEYS.includes(entry[0])
      )
    ),
    ...locale,
    TMUX_TMPDIR: directory,
  };
  const tmux = (args: string[]) => execFileAsync('tmux', args, { env, timeout: 5_000 });
  const ctx: IExecutionContext = {
    exec: (command, args = []) => execFileAsync(command, args, { env, timeout: 5_000 }),
    async execStreaming() {
      return { exitCode: 0 };
    },
    dispose() {},
  };
  return {
    ctx,
    tmux,
    /** Starts a session the way a terminal does, in the same locale as every other command. */
    async launch(name: string, identity: string) {
      const launch = buildTmuxShellLine(name, { command: 'sleep', args: ['300'] }, env, identity);
      // No client TTY is needed: creation succeeds and attachment reports that
      // stdin is not a terminal. The actual pane process remains running.
      await execFileAsync('/bin/sh', ['-c', launch.shellLine], {
        env: launch.env,
        timeout: 5_000,
      }).catch((error: unknown) => {
        expect(error).toMatchObject({ stderr: expect.stringContaining('not a terminal') });
      });
    },
    async dispose() {
      await tmux(['kill-server']).catch(() => {});
      await rm(directory, { recursive: true, force: true });
    },
  };
}
