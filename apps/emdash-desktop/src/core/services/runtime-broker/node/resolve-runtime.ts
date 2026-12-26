import type { HostRef } from '@emdash/core/primitives/host/api';
import {
  runtimeResolveErrorAsError,
  type HostRuntimesClient,
  type RuntimeBroker,
  type RuntimeResolveError,
} from '@emdash/core/services/runtime-broker/api';
import { err, type Result } from '@emdash/shared';
import type { LiveSource } from '@emdash/wire/rpc';

/** Runs `work` on the host's agent config client; an unresolved host is returned as an error. */
export async function withAgentConfigResult<T, E>(
  runtimes: Pick<RuntimeBroker, 'client'>,
  host: HostRef,
  work: (client: HostRuntimesClient['agentConfig']) => Promise<Result<T, E>>
): Promise<Result<T, E | RuntimeResolveError>> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) return err(runtime.error);
  return await work(runtime.data.agentConfig);
}

/** Resolves a live source on the host; an unresolved host throws. */
export async function resolveRuntimeSource(
  runtimes: Pick<RuntimeBroker, 'client'>,
  host: HostRef,
  source: (client: HostRuntimesClient) => LiveSource
): Promise<LiveSource> {
  const runtime = await runtimes.client(host);
  if (!runtime.success) throw runtimeResolveErrorAsError(runtime.error);
  return source(runtime.data);
}
