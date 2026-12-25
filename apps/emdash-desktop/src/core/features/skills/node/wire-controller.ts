import type { HostRef } from '@emdash/core/primitives/host/api';
import { isSkillFolderName, isValidSkillName } from '@emdash/core/primitives/skills/api';
import type { RuntimeBroker } from '@emdash/core/services/runtime-broker/api';
import { err } from '@emdash/shared';
import type { LiveModelProvider } from '@emdash/wire/rpc';
import { createController, type CallMeta, type Controller } from '@emdash/wire/rpc';
import {
  resolveRuntimeSource,
  withAgentConfigResult,
} from '@core/services/runtime-broker/node/resolve-runtime';
import { forwardLiveModel } from '@core/services/runtime-clients/node/forward-live-model';
import { skillsContract } from '../api';

type SkillsRuntimeBroker = Pick<RuntimeBroker, 'client'>;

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

function withoutHost<T extends { host: HostRef }>(input: T): Omit<T, 'host'> {
  const { host: _, ...rest } = input;
  return rest;
}

/**
 * Skill names reach the host only as one path segment: a valid new name for install and create,
 * any existing folder name for remove.
 */
function invalidSkillName(name: string) {
  return err({ type: 'invalid-state' as const, message: `Invalid skill name: "${name}"` });
}

function callOptions(meta: CallMeta): { signal?: AbortSignal } {
  return meta.signal ? { signal: meta.signal } : {};
}
