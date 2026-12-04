import type { HostRef } from '@emdash/core/primitives/host/api';
import {
  isSkillFolderName,
  isValidSkillName,
  skillNameProblem,
} from '@emdash/core/primitives/skills/api';
import { err, type Result } from '@emdash/shared';
import type { LiveModelProvider, LiveSource } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { skillsContract } from '../api';
import {
  throwSkillsRuntimeResolveError,
  type SkillsHostRuntimesClient as HostRuntimesClient,
  type SkillsRuntimeBroker,
  type SkillsRuntimeResolveError as RuntimeResolveError,
} from '../api/runtime-adapter';

export type CreateSkillsWireControllerOptions = Readonly<{
  runtimes: SkillsRuntimeBroker;
}>;

export function createSkillsWireController(options: CreateSkillsWireControllerOptions): Controller {
  return createController(skillsContract, {
    installed: createInstalledModelProvider(options.runtimes),
    install: async (input, meta) => {
      const name = input.skill.installId ?? input.skill.id;
      if (!isValidSkillName(name)) return invalidSkillName(name);
      return await withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.installSkill(withoutHost(input), callOptions(meta))
      );
    },
    remove: async (input, meta) => {
      if (!isSkillFolderName(input.name)) return invalidSkillName(input.name);
      return await withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.removeSkill(withoutHost(input), callOptions(meta))
      );
    },
    create: async (input, meta) => {
      if (!isValidSkillName(input.name)) return invalidSkillName(input.name);
      return await withAgentConfigResult(options.runtimes, input.host, (client) =>
        client.createSkill(withoutHost(input), callOptions(meta))
      );
    },
  });
}

function createInstalledModelProvider(
  runtimes: SkillsRuntimeBroker
): LiveModelProvider<typeof skillsContract.installed> {
  return forwardLiveModel(skillsContract.installed, (key, name) =>
    resolveRuntimeSource(runtimes, key.host, (runtime) =>
      runtime.agentConfig.skills.state(undefined, name).asLiveSource()
    )
  );
}

async function withAgentConfigResult<T, E>(
  runtimes: SkillsRuntimeBroker,
  host: HostRef,
  work: (client: HostRuntimesClient['agentConfig']) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return await work(runtime.data.agentConfig);
}

async function resolveRuntimeSource(
  runtimes: SkillsRuntimeBroker,
  host: HostRef,
  source: (client: HostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) throwSkillsRuntimeResolveError(runtime.error);
  return source(runtime.data);
}

function withoutHost<T extends { host: HostRef }>(input: T): Omit<T, 'host'> {
  const { host: _, ...rest } = input;
  return rest;
}

/**
 * Skill names reach the host only as one path segment: a valid new name for install and create,
 * any existing folder name for remove.
 */
function invalidSkillName(name: string) {
  const reserved = skillNameProblem(name) === 'This name is reserved by Windows.';
  const message = `Invalid skill name: "${name}"${reserved ? ' (reserved by Windows)' : ''}`;
  return err({ type: 'invalid-state' as const, message });
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}
