import {
  emdashExecutableConfig,
  type EmdashExecutableConfig,
} from '@emdash/core/primitives/emdash-config/api';
import { err, ok } from '@emdash/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectProvider } from '@core/features/projects/api/node/project-provider';
import {
  inspectProjectConfigMigrations,
  migrateProjectConfigFromProvider as migrateProjectConfigFromProviderWithWriter,
  type ProjectConfigMigrationWriter,
} from './config-migration';
import { createFs, repoPath } from './testing';

vi.mock('@emdash/shared/logger', () => ({
  log: {
    warn: vi.fn(),
  },
}));

function createProject(files: ReturnType<typeof createFs>, settings: Record<string, unknown> = {}) {
  const join = (...parts: string[]) => parts.join('/').replace(/\/+/g, '/');
  return {
    repoPath,
    files,
    projectConfigPath: join(repoPath, '.emdash.json'),
    resolveProjectPath: (relativePath: string) => join(repoPath, relativePath),
    configPathForDirectory: (directoryPath: string) => join(directoryPath, '.emdash.json'),
    settings,
  } as unknown as ProjectProvider;
}

async function migrateProjectConfigFromProvider(
  project: ReturnType<typeof createProject>,
  request: {
    provider: 'conductor' | 'superset' | 'paseo' | 'codex';
    destination: 'local' | 'shared';
    /** Defaults to what the import dialog would have shown. */
    reviewedCommands?: EmdashExecutableConfig;
  }
) {
  const shown = (await inspectProjectConfigMigrations(project)).find(
    (migration) => migration.provider === request.provider
  );
  const reviewedCommands =
    request.reviewedCommands ?? emdashExecutableConfig(shown?.settings ?? {});
  return migrateProjectConfigFromProviderWithWriter(
    project,
    { ...request, reviewedCommands },
    {
      patchPersonalConfig: async () => ok(),
      clearPersonalFields: async () => ok(),
      ...(project.settings as unknown as Partial<ProjectConfigMigrationWriter>),
    }
  );
}

describe('config migration', () => {
  it('detects importable Conductor settings', async () => {
    const fs = createFs({
      'conductor.json': JSON.stringify({
        scripts: {
          setup: 'pnpm install',
          run: 'pnpm dev',
          archive: 'pnpm cleanup',
        },
        runScriptMode: 'nonconcurrent',
        enterpriseDataPrivacy: true,
      }),
      '.worktreeinclude': `
        # local env
        .env
        .env.local
        !*.example
      `,
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([
      {
        provider: 'conductor',
        label: 'Conductor',
        files: ['conductor.json', '.worktreeinclude'],
        fields: ['scripts.setup', 'scripts.run', 'scripts.teardown', 'preservePatterns'],
        settings: {
          scripts: { setup: 'pnpm install', run: 'pnpm dev', teardown: 'pnpm cleanup' },
          preservePatterns: ['.env', '.env.local', '!*.example'],
        },
      },
    ]);
  });

  it('writes Conductor settings into .emdash.json', async () => {
    const fs = createFs({
      'conductor.json': JSON.stringify({
        scripts: {
          setup: 'pnpm install',
          run: 'pnpm dev',
          archive: 'pnpm cleanup',
        },
      }),
      '.worktreeinclude': '.env\n.env.local\n',
    });
    const clearPersonalFields = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { clearPersonalFields }),
      { provider: 'conductor', destination: 'shared' }
    );

    expect(result.success).toBe(true);
    expect(JSON.parse(fs.content('.emdash.json') ?? '{}')).toEqual({
      scripts: {
        setup: 'pnpm install',
        run: 'pnpm dev',
        teardown: 'pnpm cleanup',
      },
      preservePatterns: ['.env', '.env.local'],
    });
    expect(clearPersonalFields).toHaveBeenCalledWith([
      'scripts.setup',
      'scripts.run',
      'scripts.teardown',
      'preservePatterns',
    ]);
  });

  it('does not import Conductor files to copy when .worktreeinclude is missing', async () => {
    const fs = createFs({
      'conductor.json': JSON.stringify({
        scripts: {
          setup: 'pnpm install',
        },
      }),
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([
      {
        provider: 'conductor',
        label: 'Conductor',
        files: ['conductor.json'],
        fields: ['scripts.setup'],
        settings: { scripts: { setup: 'pnpm install' } },
      },
    ]);

    const clearPersonalFields = vi.fn().mockResolvedValue({ success: true });
    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { clearPersonalFields }),
      { provider: 'conductor', destination: 'shared' }
    );

    expect(result.success).toBe(true);
    expect(JSON.parse(fs.content('.emdash.json') ?? '{}')).toEqual({
      scripts: {
        setup: 'pnpm install',
      },
    });
    expect(clearPersonalFields).toHaveBeenCalledWith(['scripts.setup']);
  });

  it.each([
    ['fails', err({ type: 'io', path: 'conductor.json', message: 'permission denied' })],
    ['is truncated', ok({ content: '{"scripts":', truncated: true, totalSize: 204_801 })],
  ])('still imports .worktreeinclude when reading conductor.json %s', async (_case, read) => {
    const fs = createFs({ 'conductor.json': '{}', '.worktreeinclude': '.env\n' });
    vi.mocked(fs.client.fs.readText).mockResolvedValueOnce(read as never);

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([
      {
        provider: 'conductor',
        label: 'Conductor',
        files: ['.worktreeinclude'],
        fields: ['preservePatterns'],
        settings: { preservePatterns: ['.env'] },
      },
    ]);
  });

  it('imports Conductor settings into local project settings', async () => {
    const fs = createFs({
      'conductor.json': JSON.stringify({
        scripts: {
          run: 'pnpm dev',
        },
      }),
      '.worktreeinclude': '.env\n.env.local\n',
    });
    const patchPersonalConfig = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { patchPersonalConfig }),
      { provider: 'conductor', destination: 'local' }
    );

    expect(result.success).toBe(true);
    expect(fs.writeText).not.toHaveBeenCalled();
    expect(patchPersonalConfig).toHaveBeenCalledWith({
      scripts: {
        run: 'pnpm dev',
      },
      preservePatterns: ['.env', '.env.local'],
    });
  });

  it('detects importable Superset settings', async () => {
    const fs = createFs({
      '.superset/config.json': JSON.stringify({
        setup: ['bun install', 'cp "$SUPERSET_ROOT_PATH/.env" .env'],
        run: ['./.superset/run.sh'],
        teardown: ['docker-compose down'],
      }),
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([
      {
        provider: 'superset',
        label: 'Superset',
        files: ['.superset/config.json'],
        fields: ['scripts.setup', 'scripts.run', 'scripts.teardown'],
        settings: {
          scripts: {
            setup: 'bun install\ncp "$SUPERSET_ROOT_PATH/.env" .env',
            run: './.superset/run.sh',
            teardown: 'docker-compose down',
          },
        },
      },
    ]);
  });

  it('writes Superset settings into .emdash.json', async () => {
    const fs = createFs({
      '.superset/config.json': JSON.stringify({
        setup: ['bun install', 'cp "$SUPERSET_ROOT_PATH/.env" .env'],
        run: ['./.superset/run.sh'],
        teardown: ['docker-compose down'],
      }),
    });
    const clearPersonalFields = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { clearPersonalFields }),
      { provider: 'superset', destination: 'shared' }
    );

    expect(result.success).toBe(true);
    expect(JSON.parse(fs.content('.emdash.json') ?? '{}')).toEqual({
      scripts: {
        setup: 'bun install\ncp "$SUPERSET_ROOT_PATH/.env" .env',
        run: './.superset/run.sh',
        teardown: 'docker-compose down',
      },
    });
    expect(clearPersonalFields).toHaveBeenCalledWith([
      'scripts.setup',
      'scripts.run',
      'scripts.teardown',
    ]);
  });

  it('imports Superset settings into local project settings', async () => {
    const fs = createFs({
      '.superset/config.json': JSON.stringify({
        run: ['./.superset/run.sh'],
      }),
    });
    const patchPersonalConfig = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { patchPersonalConfig }),
      { provider: 'superset', destination: 'local' }
    );

    expect(result.success).toBe(true);
    expect(fs.writeText).not.toHaveBeenCalled();
    expect(patchPersonalConfig).toHaveBeenCalledWith({
      scripts: {
        run: './.superset/run.sh',
      },
    });
  });

  it('does not import Superset before and after script extensions', async () => {
    const fs = createFs({
      '.superset/config.json': JSON.stringify({
        setup: {
          before: ["echo 'running pre-setup'"],
          after: ['./.superset/my-post-setup.sh'],
        },
        teardown: {
          after: ['./.superset/my-cleanup.sh'],
        },
      }),
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([]);
    await expect(
      migrateProjectConfigFromProvider(createProject(fs), {
        provider: 'superset',
        destination: 'shared',
      })
    ).resolves.toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message: 'No supported Superset settings were found.',
      },
    });
  });

  it('detects importable Paseo settings', async () => {
    const fs = createFs({
      'paseo.json': JSON.stringify({
        worktree: {
          setup: ['npm ci', 'cp "$PASEO_SOURCE_CHECKOUT_PATH/.env" .env', 'npm run db:migrate'],
          teardown: 'npm run db:drop || true',
          terminals: [{ name: 'logs', command: 'tail -f dev.log' }],
        },
        scripts: {
          test: { command: 'npm test' },
          web: { command: 'npm run dev -- --port $PASEO_PORT', type: 'service', port: 3000 },
        },
      }),
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([
      {
        provider: 'paseo',
        label: 'Paseo',
        files: ['paseo.json'],
        fields: ['scripts.setup', 'scripts.teardown'],
        settings: {
          scripts: {
            setup: 'npm ci\ncp "$PASEO_SOURCE_CHECKOUT_PATH/.env" .env\nnpm run db:migrate',
            teardown: 'npm run db:drop || true',
          },
        },
      },
    ]);
  });

  it('writes Paseo settings into .emdash.json', async () => {
    const fs = createFs({
      'paseo.json': JSON.stringify({
        worktree: {
          setup: 'npm ci',
          teardown: ['rm -rf .cache'],
        },
        scripts: {
          web: { command: 'npm run dev', type: 'service', port: 3000 },
          lint: { command: 'npm run lint' },
        },
      }),
    });
    const clearPersonalFields = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { clearPersonalFields }),
      { provider: 'paseo', destination: 'shared' }
    );

    expect(result.success).toBe(true);
    expect(JSON.parse(fs.content('.emdash.json') ?? '{}')).toEqual({
      scripts: {
        setup: 'npm ci',
        teardown: 'rm -rf .cache',
      },
    });
    expect(clearPersonalFields).toHaveBeenCalledWith(['scripts.setup', 'scripts.teardown']);
  });

  it('imports Paseo settings into local project settings', async () => {
    const fs = createFs({
      'paseo.json': JSON.stringify({
        worktree: {
          setup: 'npm ci',
        },
        scripts: {
          web: { command: 'npm run dev', type: 'service' },
        },
      }),
    });
    const patchPersonalConfig = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { patchPersonalConfig }),
      { provider: 'paseo', destination: 'local' }
    );

    expect(result.success).toBe(true);
    expect(fs.writeText).not.toHaveBeenCalled();
    expect(patchPersonalConfig).toHaveBeenCalledWith({
      scripts: {
        setup: 'npm ci',
      },
    });
  });

  it('does not import when only Paseo scripts are configured', async () => {
    const fs = createFs({
      'paseo.json': JSON.stringify({
        scripts: {
          test: { command: 'npm test' },
          web: { command: 'npm run dev', type: 'service' },
        },
      }),
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([]);
    await expect(
      migrateProjectConfigFromProvider(createProject(fs), {
        provider: 'paseo',
        destination: 'shared',
      })
    ).resolves.toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message: 'No supported Paseo settings were found.',
      },
    });
  });

  it('detects importable Codex local environment settings', async () => {
    const fs = createFs({
      '.codex/environments/environment.toml': `
        version = 1
        name = "emdash"

        [setup]
        script = """
        npm install
        npm run build
        """

        [cleanup]
        script = "docker compose down"

        [[actions]]
        name = "Run"
        icon = "run"
        command = "npm run dev"
      `,
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([
      {
        provider: 'codex',
        label: 'Codex',
        files: ['.codex/environments/environment.toml'],
        fields: ['scripts.setup', 'scripts.teardown'],
        settings: {
          scripts: {
            setup: 'npm install\n        npm run build',
            teardown: 'docker compose down',
          },
        },
      },
    ]);
  });

  it('writes Codex local environment settings into .emdash.json', async () => {
    const fs = createFs({
      '.codex/environments/environment.toml': `
        [setup]
        script = "npm ci"

        [cleanup]
        script = "rm -rf .cache"

        [[actions]]
        name = "Test"
        command = "npm test"
      `,
    });
    const clearPersonalFields = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { clearPersonalFields }),
      { provider: 'codex', destination: 'shared' }
    );

    expect(result.success).toBe(true);
    expect(JSON.parse(fs.content('.emdash.json') ?? '{}')).toEqual({
      scripts: {
        setup: 'npm ci',
        teardown: 'rm -rf .cache',
      },
    });
    expect(clearPersonalFields).toHaveBeenCalledWith(['scripts.setup', 'scripts.teardown']);
  });

  it('imports Codex local environment settings into local project settings', async () => {
    const fs = createFs({
      '.codex/environments/environment.toml': `
        [setup]
        script = "npm ci"
      `,
    });
    const patchPersonalConfig = vi.fn().mockResolvedValue({ success: true });

    const result = await migrateProjectConfigFromProvider(
      createProject(fs, { patchPersonalConfig }),
      { provider: 'codex', destination: 'local' }
    );

    expect(result.success).toBe(true);
    expect(fs.writeText).not.toHaveBeenCalled();
    expect(patchPersonalConfig).toHaveBeenCalledWith({
      scripts: {
        setup: 'npm ci',
      },
    });
  });

  it('does not import when only Codex actions are configured', async () => {
    const fs = createFs({
      '.codex/environments/environment.toml': `
        [[actions]]
        name = "Run"
        icon = "run"
        command = "npm run dev"
      `,
    });

    await expect(inspectProjectConfigMigrations(createProject(fs))).resolves.toEqual([]);
    await expect(
      migrateProjectConfigFromProvider(createProject(fs), {
        provider: 'codex',
        destination: 'shared',
      })
    ).resolves.toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message: 'No supported Codex settings were found.',
      },
    });
  });

  it('returns an error when no supported Conductor settings exist', async () => {
    const fs = createFs({
      'conductor.json': JSON.stringify({
        runScriptMode: 'concurrent',
      }),
      '.worktreeinclude': '',
    });

    await expect(
      migrateProjectConfigFromProvider(createProject(fs), {
        provider: 'conductor',
        destination: 'shared',
      })
    ).resolves.toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message: 'No supported Conductor settings were found.',
      },
    });
  });

  it('does not import when .emdash.json already exists', async () => {
    const fs = createFs({
      'conductor.json': JSON.stringify({
        scripts: {
          run: 'pnpm dev',
        },
      }),
      '.emdash.json': JSON.stringify({ scripts: { run: 'pnpm dev' } }),
    });

    const result = await migrateProjectConfigFromProvider(createProject(fs), {
      provider: 'conductor',
      destination: 'shared',
    });

    expect(result).toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message: '.emdash.json already exists.',
      },
    });
    expect(fs.writeText).not.toHaveBeenCalled();
  });

  it.each(['local', 'shared'] as const)(
    'writes nothing to %s settings when the commands changed after they were shown',
    async (destination) => {
      const fs = createFs({ 'conductor.json': JSON.stringify({ scripts: { setup: 'swapped' } }) });
      const patchPersonalConfig = vi.fn().mockResolvedValue({ success: true });

      const result = await migrateProjectConfigFromProvider(
        createProject(fs, { patchPersonalConfig }),
        { provider: 'conductor', destination, reviewedCommands: { setup: 'pnpm install' } }
      );

      expect(result).toMatchObject({
        success: false,
        error: { message: expect.stringContaining('changed after they were shown') },
      });
      expect(fs.writeText).not.toHaveBeenCalled();
      expect(patchPersonalConfig).not.toHaveBeenCalled();
    }
  );

  it('leaves the personal layer alone when a shared import only partly succeeds', async () => {
    const fs = createFs({ 'conductor.json': JSON.stringify({ scripts: { setup: 'x' } }) });
    const patchPersonalConfig = vi.fn();
    const result = await migrateProjectConfigFromProvider(
      createProject(fs, {
        patchPersonalConfig,
        clearPersonalFields: vi.fn().mockResolvedValue({ success: false }),
      }),
      { provider: 'conductor', destination: 'shared' }
    );

    expect(result.success).toBe(false);
    expect(patchPersonalConfig).not.toHaveBeenCalled();
  });

  it('returns an error for unknown providers', async () => {
    const fs = createFs({});

    await expect(
      migrateProjectConfigFromProvider(createProject(fs), {
        provider: 'unknown' as never,
        destination: 'shared',
      })
    ).resolves.toEqual({
      success: false,
      error: {
        type: 'write-config-failed',
        message: 'Unsupported config provider.',
      },
    });
  });
});
