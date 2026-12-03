/**
 * Property: a tmux-backed launch carries the task environment exactly, out of process arguments,
 * and within the kernel's per-string limit.
 *
 * For every task environment (identifier keys, values of any Unicode text with quotes, newlines,
 * backslashes, `$`, astral characters, up to 100 KB each):
 *   (args)   no value appears in the launcher's command line;
 *   (size)   every launcher environment string `KEY=value` is at most 128 KiB as UTF-8;
 *   (exact)  replaying the transfer the way the pane does (`read -r` + `eval` in /bin/sh, from an
 *            empty environment) yields exactly the task's variables and values.
 *
 * Guards (PR #3329):
 *   fb8e814f4b  the transfer split only between statements, so one quoted value could exceed
 *               128 KiB and the launch failed with E2BIG
 *   c185ffad73  task environment values were passed in process arguments
 */
import { spawnSync } from 'node:child_process';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { resolveLocalPtySpawn } from './local-spawn';
import { buildTmuxShellLine } from './tmux-commands';

const MAX_ENV_STRING_BYTES = 128 * 1024;
// No PATH: a shell started with an empty environment sets its own default.
const KEYS = ['TASK_A', 'TASK_B', 'GH_TOKEN', 'NODE_OPTIONS', 'X1', 'emdash_lower'];

const piece = fc.oneof(
  { weight: 6, arbitrary: fc.string({ unit: 'binary', maxLength: 8 }) },
  { weight: 2, arbitrary: fc.constantFrom("'", '"', '\\', '$', '`', '\n', '\r', ' ', '😀', '\t') },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.constantFrom("'", '😀', 'a', '\n'), fc.integer({ min: 1_000, max: 34_000 }))
      .map(([c, n]) => c.repeat(n)),
  }
);
// Any single environment string must itself fit the kernel limit, or no exec could carry it.
const value = fc
  .array(piece, { maxLength: 4 })
  .map((parts) => parts.join('').replaceAll('\0', ''))
  .filter((v) => Buffer.byteLength(v, 'utf8') <= 100_000);
const env = fc.dictionary(fc.constantFrom(...KEYS), value, { maxKeys: 4 });

/** What the pane does with the transfer, minus tmux: an empty env, read + eval, then dump. */
function replay(transfer: string): Record<string, string> | null {
  // The shell starts from an empty environment, like the pane, replays the transfer, and prints
  // each task key it ended up with as NUL-separated KEY=value (POSIX printf; no `env -0`, which
  // macOS lacks).
  const dump = KEYS.map(
    (k) => `if [ "\${${k}+set}" = set ]; then printf '%s\\0' "${k}=\$${k}"; fi`
  ).join('; ');
  const script =
    "EMDASH_TMUX_ENV_NL='\n'; " +
    'while IFS= read -r EMDASH_TMUX_ENV_LINE; do eval "$EMDASH_TMUX_ENV_LINE"; done; ' +
    '[ "${EMDASH_TMUX_ENV_END-}" = 1 ] || exit 1; ' +
    dump;
  const result = spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', script], {
    input: transfer,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10_000,
  });
  if (result.status !== 0) return null;
  const out: Record<string, string> = {};
  for (const entry of result.stdout.toString('utf8').split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

const smallValue = fc
  .array(fc.oneof(piece.filter((p) => p.length < 64)), { maxLength: 6 })
  .map((parts) => parts.join('').replaceAll('\0', ''));
const smallEnv = fc.dictionary(fc.constantFrom(...KEYS), smallValue, { maxKeys: 4 });

function launchFor(taskEnv: Record<string, string>) {
  // Tag every value so "appears in argv" is unambiguous.
  const tagged = Object.fromEntries(
    Object.entries(taskEnv).map(([k, v], i) => [k, `SECRET${i}:${v}`])
  );
  const launch = buildTmuxShellLine('task', { command: 'agent', args: ['run'] }, tagged);
  const chunks = Object.keys(launch.env)
    .filter((k) => /^EMDASH_TMUX_ENV_\d+$/.test(k))
    .sort((a, b) => Number(a.split('_').at(-1)) - Number(b.split('_').at(-1)));
  return { tagged, launch, transfer: chunks.map((k) => launch.env[k]).join('') };
}

const NUM_RUNS = fc.readConfigureGlobal().numRuns ?? 100;
const TIMEOUT_MS = Math.max(15_000, 30 * NUM_RUNS);
const LIMITS = { interruptAfterTimeLimit: TIMEOUT_MS * 0.8, markInterruptAsFailure: true };

// The replay runs /bin/sh; there is none on Windows.
describe.skipIf(process.platform === 'win32')('tmux environment transfer (property)', () => {
  it(
    'keeps values out of argv and every launcher env string within 128 KiB',
    () => {
      fc.assert(
        fc.property(env, (taskEnv) => {
          const { tagged, launch } = launchFor(taskEnv);
          // The real entry point: what the PTY is spawned with for a tmux-backed agent.
          const spawn = resolveLocalPtySpawn({
            intent: {
              kind: 'run-command',
              cwd: '/repo',
              command: { kind: 'argv', command: 'agent', args: ['run'] },
              tmux: { name: 'task' },
            },
            platform: 'linux',
            env: tagged,
          });
          const argv = JSON.stringify(spawn.invocation);
          for (let i = 0; i < Object.keys(tagged).length; i += 1) {
            expect(launch.shellLine).not.toContain(`SECRET${i}:`);
            expect(argv).not.toContain(`SECRET${i}:`);
          }
          for (const [k, v] of Object.entries(launch.env)) {
            expect(Buffer.byteLength(`${k}=${v}`, 'utf8'), k).toBeLessThanOrEqual(
              MAX_ENV_STRING_BYTES
            );
          }
        }),
        LIMITS
      );
    },
    TIMEOUT_MS
  );

  it(
    'replays to exactly the task environment',
    () => {
      fc.assert(
        fc.property(smallEnv, (taskEnv) => {
          const { tagged, transfer } = launchFor(taskEnv);
          expect(replay(transfer)).toEqual(tagged);
        }),
        LIMITS
      );
      // Each run spawns a shell, so this one scales its timeout with the run count.
    },
    TIMEOUT_MS
  );
});
