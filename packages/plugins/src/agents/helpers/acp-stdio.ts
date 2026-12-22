import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream, type AnyMessage } from '@agentclientprotocol/sdk';
import type {
  AcpAgentApi,
  AcpClientFactory,
  AcpProcessIo,
  AcpSpawnContext,
  AcpSpawnResult,
  IAcpBehavior,
} from '@emdash/core/services/agent-plugins/api/plugins';

type NativeAcpSpawnResult = Omit<AcpSpawnResult, 'command'> & {
  command?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The v1 SDK accepts mixed choices on session/new but silently drops the
// entire select on session/update. Adapt only that shape, before SDK validation.
function normalizeConfigUpdate(message: AnyMessage) {
  if ('id' in message || message.method !== 'session/update' || !isRecord(message.params)) return;
  const update = message.params.update;
  if (
    !isRecord(update) ||
    update.sessionUpdate !== 'config_option_update' ||
    !Array.isArray(update.configOptions)
  )
    return;
  for (const option of update.configOptions) {
    if (!isRecord(option) || option.type !== 'select' || !Array.isArray(option.options)) continue;
    const items: unknown[] = option.options;
    const groupIds = new Set(
      items.flatMap((item) =>
        isRecord(item) && typeof item.group === 'string' ? [item.group] : []
      )
    );
    if (!groupIds.size || !items.some((item) => isRecord(item) && 'value' in item)) continue;
    option.options = items.map((item) => {
      if (!isRecord(item) || 'group' in item || typeof item.value !== 'string') return item;
      let group = `choice:${item.value}`;
      while (groupIds.has(group)) group = `:${group}`;
      groupIds.add(group);
      return { group, name: '', options: [item] };
    });
  }
}

export function connectStdioAcp(io: AcpProcessIo, toClient: AcpClientFactory): AcpAgentApi {
  const stream = ndJsonStream(
    Writable.toWeb(io.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(io.stdout) as unknown as ReadableStream<Uint8Array>
  );
  return new ClientSideConnection((agent) => toClient(agent as never), {
    writable: stream.writable,
    readable: stream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform(message, controller) {
          normalizeConfigUpdate(message);
          controller.enqueue(message);
        },
      })
    ),
  });
}

export function createNativeAcpBehavior(
  buildSpawn: (ctx: AcpSpawnContext) => NativeAcpSpawnResult
): IAcpBehavior {
  return {
    buildSpawn: (ctx) => {
      const spawn = buildSpawn(ctx);
      return {
        command: spawn.command ?? ctx.cli,
        args: spawn.args,
        env: spawn.env,
      };
    },
    connect: connectStdioAcp,
  };
}
