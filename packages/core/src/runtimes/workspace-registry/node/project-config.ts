import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  EMDASH_EXECUTABLE_FIELDS,
  emdashExecutableConfig,
  type EmdashConfig,
  type EmdashExecutableConfig,
  type EmdashScriptsConfig,
} from '#primitives/emdash-config/api';
import type {
  ImportLegacyLifecycleSettingsInput,
  PatchPersonalProjectConfigInput,
  PersonalProjectConfig,
  ProjectConfigSources,
  ResolvedProjectConfig,
  TeamConfigState,
} from '../api';
import type { WorkspaceConfigEntry } from './config-model';
import type { DurableWorkspaceRecord } from './persistence/record-store';

export const BUILT_IN_AUTO_RUN_SETUP = true;
export const BUILT_IN_AUTO_RUN_RUN = false;
export const BUILT_IN_PRESERVE_PATTERNS: readonly string[] = [];

export type ProjectConfigHostDefaults = { shellSetup?: string };

/** Shown wherever a team command is skipped for lack of approval. */
export const TEAM_CONFIG_PENDING_MESSAGE = 'Needs approval in Project Settings';

/** SHA-256 over the commands in a fixed field order; null when there are none. */
export function teamConfigDigest(commands: EmdashExecutableConfig): string | null {
  const fields = EMDASH_EXECUTABLE_FIELDS.map((field) => [field, commands[field] ?? null]);
  if (fields.every(([, command]) => command === null)) return null;
  return createHash('sha256')
    .update(JSON.stringify(Object.fromEntries(fields)))
    .digest('hex');
}

function resolveTeamConfig(
  config: EmdashConfig,
  approvedDigest: string | undefined
): TeamConfigState {
  const commands = emdashExecutableConfig(config);
  const digest = teamConfigDigest(commands);
  if (digest === null) return { status: 'none', digest, commands };
  return { status: digest === approvedDigest ? 'approved' : 'pending', digest, commands };
}

/** Team scripts that would run if the config were approved; empty unless it is pending. */
export function withheldTeamScripts(config: {
  resolved: ResolvedProjectConfig;
  teamConfig?: TeamConfigState;
}): (keyof EmdashScriptsConfig)[] {
  const { resolved, teamConfig } = config;
  if (teamConfig?.status !== 'pending') return [];
  return (['prepare', 'setup', 'run', 'teardown'] as const).filter(
    (script) => teamConfig.commands[script] !== undefined && resolved[script] === undefined
  );
}

/**
 * The one place team commands become executable. Every executor (activation, teardown,
 * manual runs, session shell setup, automations) takes its commands from this result, so
 * a config that is not approved is stripped here and nowhere else.
 */
export function resolveProjectConfig(input: {
  personalConfig: PersonalProjectConfig;
  workspaceConfig: EmdashConfig;
  hostSettings: ProjectConfigHostDefaults;
  untrusted?: boolean;
}): { resolved: ResolvedProjectConfig; teamConfig: TeamConfigState } {
  const teamConfig = resolveTeamConfig(
    input.workspaceConfig,
    input.personalConfig.approvedTeamConfigDigest
  );
  const teamCommandsAllowed = teamConfig.status !== 'pending';
  const personalPreservePatterns = input.personalConfig.preservePatterns;
  const teamPreservePatterns = input.workspaceConfig.preservePatterns;
  const resolved = {
    preservePatterns:
      personalPreservePatterns !== undefined
        ? { value: [...personalPreservePatterns], from: 'personal' as const }
        : teamPreservePatterns !== undefined
          ? { value: [...teamPreservePatterns], from: 'team' as const }
          : { value: [...BUILT_IN_PRESERVE_PATTERNS], from: 'built-in' as const },
    env:
      input.personalConfig.env !== undefined
        ? { value: { ...input.personalConfig.env }, from: 'personal' as const }
        : { value: {}, from: 'built-in' as const },
  } as ResolvedProjectConfig;
  for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
    const personal = input.personalConfig.scripts?.[script];
    const team = input.workspaceConfig.scripts?.[script];
    if (personal !== undefined) {
      resolved[script] = { value: personal, from: 'personal' };
    } else if (team !== undefined && teamCommandsAllowed) {
      resolved[script] = { value: teamConfig.commands[script] ?? '', from: 'team' };
    }
  }

  const teamShellSetup = input.workspaceConfig.shellSetup;
  const hostShellSetup = input.hostSettings.shellSetup;
  if (teamShellSetup !== undefined && teamCommandsAllowed) {
    resolved.shellSetup = { value: teamConfig.commands.shellSetup ?? '', from: 'team' };
  } else if (hostShellSetup !== undefined) {
    resolved.shellSetup = { value: hostShellSetup, from: 'host-default' };
  }
  resolved.autoRunSetup =
    input.personalConfig.autoRunSetup === undefined
      ? { value: BUILT_IN_AUTO_RUN_SETUP, from: 'built-in' }
      : { value: input.personalConfig.autoRunSetup, from: 'personal' };
  resolved.autoRunRun =
    input.personalConfig.autoRunRun === undefined
      ? { value: BUILT_IN_AUTO_RUN_RUN, from: 'built-in' }
      : { value: input.personalConfig.autoRunRun, from: 'personal' };

  if (input.untrusted) {
    delete resolved.prepare;
    delete resolved.setup;
    delete resolved.run;
    delete resolved.teardown;
    resolved.shellSetup = input.hostSettings.shellSetup
      ? { value: input.hostSettings.shellSetup, from: 'host-default' }
      : undefined;
    resolved.autoRunSetup = { value: false, from: 'built-in' };
    resolved.autoRunRun = { value: false, from: 'built-in' };
  }

  return { resolved, teamConfig };
}

/**
 * Aggregates the team config files represented by a project's records. Sources are
 * root-first, then ordered by working-directory path and record id. If corrupt state
 * contains duplicate working-directory records, the root wins; otherwise the lowest
 * record id wins. Each working directory therefore contributes at most once.
 */
export function collectProjectConfigSources(
  records: readonly DurableWorkspaceRecord[],
  configs: Pick<ReadonlyMap<string, WorkspaceConfigEntry>, 'get'>,
  pathIdentity: (path: string) => string = (path) => path
): ProjectConfigSources {
  const sources = emptyProjectConfigSources();
  const ordered = [...records].sort((left, right) => {
    const leftRoot = left.parentId === null ? 0 : 1;
    const rightRoot = right.parentId === null ? 0 : 1;
    return (
      leftRoot - rightRoot || compareText(left.path, right.path) || compareText(left.id, right.id)
    );
  });
  const seenPaths = new Set<string>();

  for (const record of ordered) {
    const pathKey = pathIdentity(record.path);
    if (seenPaths.has(pathKey)) continue;
    seenPaths.add(pathKey);
    const entry = configs.get(record.id);
    if (!entry) continue;
    const configPath = path.join(record.path, '.emdash.json');
    if (entry.config.preservePatterns !== undefined) {
      sources.preservePatterns.push({
        workspaceId: record.id,
        path: configPath,
        value: [...entry.config.preservePatterns],
      });
    }
    for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
      const value = entry.config.scripts?.[script];
      if (value !== undefined) {
        sources[script].push({ workspaceId: record.id, path: configPath, value });
      }
    }
    if (entry.config.shellSetup !== undefined) {
      sources.shellSetup.push({
        workspaceId: record.id,
        path: configPath,
        value: entry.config.shellSetup,
      });
    }
  }

  return sources;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function applyPersonalProjectConfigPatch(
  current: PersonalProjectConfig,
  input: PatchPersonalProjectConfigInput
): PersonalProjectConfig {
  const next: PersonalProjectConfig = {
    ...current,
    ...(current.scripts ? { scripts: { ...current.scripts } } : {}),
  };

  for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
    const value = input.patch.scripts?.[script];
    if (value === undefined) continue;
    if (value === null) delete next.scripts?.[script];
    else (next.scripts ??= {})[script] = value;
  }

  if (input.patch.preservePatterns !== undefined) {
    if (input.patch.preservePatterns === null) delete next.preservePatterns;
    else next.preservePatterns = [...input.patch.preservePatterns];
  }

  if (input.patch.env !== undefined) {
    if (input.patch.env === null || Object.keys(input.patch.env).length === 0) delete next.env;
    else next.env = { ...input.patch.env };
  }

  applyToggle(next, 'autoRunSetup', input.patch.autoRunSetup, BUILT_IN_AUTO_RUN_SETUP);
  applyToggle(next, 'autoRunRun', input.patch.autoRunRun, BUILT_IN_AUTO_RUN_RUN);

  if (next.scripts && Object.keys(next.scripts).length === 0) delete next.scripts;
  return next;
}

export function applyLegacyLifecycleSettingsImport(
  current: PersonalProjectConfig,
  input: ImportLegacyLifecycleSettingsInput
): PersonalProjectConfig {
  const scripts: EmdashScriptsConfig = { ...current.scripts };
  for (const script of ['prepare', 'setup', 'run', 'teardown'] as const) {
    if (scripts[script] === undefined && input.settings.scripts?.[script] !== undefined) {
      scripts[script] = input.settings.scripts[script];
    }
  }
  const next: PersonalProjectConfig = {
    ...current,
    ...(Object.keys(scripts).length > 0 ? { scripts } : {}),
  };
  if (next.preservePatterns === undefined && input.settings.preservePatterns !== undefined) {
    next.preservePatterns = [...input.settings.preservePatterns];
  }
  if (next.autoRunSetup === undefined && input.settings.autoRunSetup !== undefined) {
    applyToggle(next, 'autoRunSetup', input.settings.autoRunSetup, BUILT_IN_AUTO_RUN_SETUP);
  }
  if (next.autoRunRun === undefined && input.settings.autoRunRun !== undefined) {
    applyToggle(next, 'autoRunRun', input.settings.autoRunRun, BUILT_IN_AUTO_RUN_RUN);
  }
  return next;
}

function applyToggle(
  next: PersonalProjectConfig,
  key: 'autoRunSetup' | 'autoRunRun',
  value: boolean | null | undefined,
  builtIn: boolean
): void {
  if (value === undefined) return;
  if (value === null || value === builtIn) delete next[key];
  else next[key] = value;
}

export function emptyProjectConfigSources(): ProjectConfigSources {
  return { preservePatterns: [], prepare: [], setup: [], run: [], teardown: [], shellSetup: [] };
}
