import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTerminalEnv } from './terminal-env';

const hasLocale = process.platform !== 'win32' && spawnSync('locale', ['charmap']).status === 0;
const cwd = mkdtempSync(join(tmpdir(), 'emdash-terminal-locale-'));
beforeAll(() => writeFileSync(join(cwd, 'đ-ćevapi.txt'), ''));
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

function run(command: string, args: string[], locale: Record<string, string>, input = '') {
  const env = buildTerminalEnv({ baseEnv: { PATH: process.env.PATH, ...locale } });
  return execFileSync(command, args, { cwd, env, input, encoding: 'utf8' }).trim();
}

const LOCALES: Array<[string, Record<string, string>]> = [
  ['no locale', {}],
  ['LANG=C', { LANG: 'C' }],
  ['LC_CTYPE=POSIX', { LC_CTYPE: 'POSIX' }],
  ['LANG=C and LC_CTYPE=C', { LANG: 'C', LC_CTYPE: 'C' }],
  ['LANG and LC_ALL=POSIX', { LANG: 'POSIX', LC_ALL: 'POSIX' }],
  ['LC_ALL=C over a UTF-8 LANG', { LANG: 'en_US.UTF-8', LC_CTYPE: 'C', LC_ALL: 'C' }],
];

describe.skipIf(!hasLocale)('programs started with the terminal env', () => {
  it.each(LOCALES)('read text as UTF-8 with %s', (_name, locale) => {
    expect(run('locale', ['charmap'], locale)).toBe('UTF-8');
    expect(run('wc', ['-m'], locale, 'ćevapi đ')).toBe('8');
    expect(run('ls', ['-q'], locale)).toBe('đ-ćevapi.txt');
  });
});
