import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createBoundExec, type BoundExec } from '#services/exec/api';
import { computeRemotesState } from './remotes';

function createRemoteExec(stdout: string): BoundExec {
  return {
    file: 'git',
    cwd: '/repo',
    async exec(args) {
      expect(args).toEqual(['remote', '-v']);
      return { stdout, stderr: '' };
    },
    async execStreaming() {
      throw new Error('unexpected streaming Git execution');
    },
    async execBuffer() {
      throw new Error('unexpected buffered Git execution');
    },
    spawn() {
      throw new Error('unexpected spawned Git execution');
    },
    withCwd() {
      return this;
    },
  };
}

describe('computeRemotesState', () => {
  it('retains local remotes whose path contains spaces', async () => {
    const exec = createRemoteExec(
      ['upstream\t/Users/me/my project (fetch)', 'upstream\t/Users/me/my project (push)'].join('\n')
    );

    await expect(computeRemotesState(exec)).resolves.toEqual({
      remotes: [{ name: 'upstream', url: '/Users/me/my project' }],
    });
  });

  it('retains fetch remotes with partial-clone annotations', async () => {
    const exec = createRemoteExec(
      [
        'origin\thttps://github.com/generalaction/emdash (fetch) [blob:none]',
        'origin\thttps://github.com/generalaction/emdash (push)',
      ].join('\n')
    );

    await expect(computeRemotesState(exec)).resolves.toEqual({
      remotes: [{ name: 'origin', url: 'https://github.com/generalaction/emdash' }],
    });
  });

  it('keeps URLs verbatim, including edge spaces and marker-like text', async () => {
    // Real `git remote -v` output (git 2.54) for remotes added with these exact paths.
    const exec = createRemoteExec(
      'ends_fetch\t/tmp/x (fetch) (fetch)\nends_fetch\t/tmp/x (fetch) (push)\n' +
        'sp_lead\t /tmp/lead space (fetch)\nsp_lead\t /tmp/lead space (push)\n' +
        'sp_trail\t/tmp/trail space  (fetch)\nsp_trail\t/tmp/trail space  (push)\n' +
        'tricky\t/tmp/repo (fetch) [foo (fetch) [blob:none]\ntricky\t/tmp/repo (fetch) [foo (push)\n'
    );

    await expect(computeRemotesState(exec)).resolves.toEqual({
      remotes: [
        { name: 'ends_fetch', url: '/tmp/x (fetch)' },
        { name: 'sp_lead', url: ' /tmp/lead space' },
        { name: 'sp_trail', url: '/tmp/trail space ' },
        { name: 'tricky', url: '/tmp/repo (fetch) [foo' },
      ],
    });
  });

  it('reports the fetch URL when a separate push URL is configured', async () => {
    const exec = createRemoteExec(
      [
        'origin\thttps://example.com/fetch path (fetch)',
        'origin\thttps://example.com/push path (push)',
      ].join('\n')
    );

    await expect(computeRemotesState(exec)).resolves.toEqual({
      remotes: [{ name: 'origin', url: 'https://example.com/fetch path' }],
    });
  });

  it('keeps Windows and non-ASCII local remote paths whole', async () => {
    const exec = createRemoteExec(
      [
        'win\tC:\\Users\\me\\my project\\café (fetch)',
        'win\tC:\\Users\\me\\my project\\café (push)',
        'fwd\tC:/Users/me/my project (fetch)',
        'fwd\tC:/Users/me/my project (push)',
      ].join('\n')
    );

    await expect(computeRemotesState(exec)).resolves.toEqual({
      remotes: [
        { name: 'win', url: 'C:\\Users\\me\\my project\\café' },
        { name: 'fwd', url: 'C:/Users/me/my project' },
      ],
    });
  });

  it('parses CRLF output', async () => {
    const exec = createRemoteExec(
      'origin\t/Users/me/my project (fetch)\r\norigin\t/Users/me/my project (push)\r\n'
    );

    await expect(computeRemotesState(exec)).resolves.toEqual({
      remotes: [{ name: 'origin', url: '/Users/me/my project' }],
    });
  });

  it('handles 50,000-character hostile lines without running any regex', async () => {
    const spaces = ' '.repeat(50_000);
    const stdout = [
      `origin\t${spaces}x`,
      `origin\thttp://x${spaces}(fetch) ${spaces}x`,
      `other\t/${spaces} (fetch) [${spaces}`,
      `wide\t/${spaces} (fetch)`,
    ].join('\n');
    const exec: BoundExec = {
      ...createRemoteExec(stdout),
      exec: async () => ({ stdout, stderr: '' }),
    };
    const regexExec = vi.spyOn(RegExp.prototype, 'exec');
    let regexCalls: number;
    let state: Awaited<ReturnType<typeof computeRemotesState>>;
    try {
      state = await computeRemotesState(exec);
      regexCalls = regexExec.mock.calls.length;
    } finally {
      regexExec.mockRestore();
    }

    expect(regexCalls).toBe(0);
    expect(state).toEqual({ remotes: [{ name: 'wide', url: `/${spaces}` }] });
  });
});

describe('computeRemotesState against a real repository', () => {
  it('reports a local remote whose directory path contains spaces', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'emdash-remotes-')));
    try {
      const repo = path.join(root, 'repo');
      const remote = path.join(root, 'my project');
      await fs.mkdir(repo);
      await fs.mkdir(remote);
      execFileSync('git', ['init', '--quiet'], { cwd: repo });
      execFileSync('git', ['remote', 'add', 'upstream', remote], { cwd: repo });

      const state = await computeRemotesState(createBoundExec({ file: 'git', cwd: repo }));

      expect(state.remotes).toHaveLength(1);
      expect(state.remotes[0]?.name).toBe('upstream');
      // Git stores and prints the path verbatim, whatever separator was supplied.
      expect(state.remotes[0]?.url.replaceAll('\\', '/')).toBe(remote.replaceAll('\\', '/'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 15_000);
});
