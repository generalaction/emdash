/**
 * Property: a tmux-backed launch carries the task environment exactly, out of process arguments,
 * and within the kernel's per-string limit.
 *
 * For every task environment (identifier keys, values of any Unicode text with quotes, newlines,
 * backslashes, `$`, astral characters, up to 100 KB each):
 *   (args)   no value appears in the launcher's command line;
 *   (size)   every launcher environment string `KEY=value` plus its terminating NUL is at most
 *            128 KiB as UTF-8;
 *   (exact)  replaying the transfer the way the pane does (`read -r` + `eval` in /bin/sh, from an
 *            empty environment) yields exactly the task's variables and values. The transfer is
 *            built as a launch builds it: each chunk encoded to UTF-8 on its own, the bytes
 *            joined; large values put characters outside the BMP across chunk boundaries.
 *
 * Guards (PR #3329):
 *   fb8e814f4b  the transfer split only between statements, so one quoted value could exceed
 *               128 KiB and the launch failed with E2BIG; and the size split it introduced keeps
 *               surrogate pairs in one chunk (without that, each half encodes to U+FFFD)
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
function replay(transfer: Buffer): Record<string, string> | null {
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
  // A launch hands each chunk to the launcher as its own environment string, so each is encoded
  // to UTF-8 on its own; the launcher joins the bytes. Join the same way here, never in JS.
  const transfer = Buffer.concat(chunks.map((k) => Buffer.from(launch.env[k]!, 'utf8')));
  return { tagged, launch, chunks, transfer };
}

/**
 * Values that make the transfer span several chunks with a character outside the BMP across a
 * chunk boundary: a short ASCII lead (0–3 characters shifts the parity) and a long run of a
 * 2-unit character, so the 32,768-unit cut falls inside a surrogate pair half the time.
 */
const astralChar = fc.constantFrom('😀', '𝄞', '🀄', '\u{10FFFD}');
const largeValue = fc
  .tuple(fc.integer({ min: 0, max: 3 }), astralChar, fc.integer({ min: 16_400, max: 24_000 }))
  .map(([lead, ch, n]) => 'a'.repeat(lead) + ch.repeat(n));
const largeEnv = fc
  .tuple(
    fc.constantFrom(...KEYS),
    largeValue,
    fc.dictionary(fc.constantFrom(...KEYS), smallValue, { maxKeys: 2 })
  )
  .map(([key, big, rest]) => ({ ...rest, [key]: big }));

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
            // The kernel counts the terminating NUL of each environment string.
            expect(Buffer.byteLength(`${k}=${v}`, 'utf8') + 1, k).toBeLessThanOrEqual(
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

  it(
    'carries large values with characters outside the BMP across chunk boundaries exactly',
    () => {
      fc.assert(
        fc.property(largeEnv, (taskEnv) => {
          const { launch, chunks, transfer } = launchFor(taskEnv);
          expect(chunks.length, 'the transfer spans several chunks').toBeGreaterThan(1);
          // The bytes the launcher joins decode to exactly the text the launch meant to send:
          // no chunk ends in half a surrogate pair (which would encode to U+FFFD). The previous
          // test replays such text in the shell; replaying 60+ KB values here would be too slow.
          const intended = chunks.map((k) => launch.env[k]).join('');
          expect(transfer.toString('utf8') === intended, 'a chunk split a character').toBe(true);
        }),
        LIMITS
      );
    },
    TIMEOUT_MS
  );
});
