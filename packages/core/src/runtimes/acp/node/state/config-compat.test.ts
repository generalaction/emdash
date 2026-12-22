import { flushStateTurn } from '@emdash/wire/state';
import { expect, it } from 'vitest';
import { createMemorySessionIntentStore } from '#services/session-intents/api';
import {
  agentConfigOptionSchema,
  providerChoiceItems,
  sessionConfigStateSchema,
  type SessionConfigState,
} from '../../api/models/config';
import { makeAcpHarness, makeStartInput } from '../acp-test-support';
import { AcpRuntime } from '../runtime/runtime';
import { persistedIntentV1Schema } from '../runtime/session-intent-schemas';
import {
  closedSessionState,
  createAcpSessionLiveHost,
  createAcpSubagentLiveHost,
} from './live-models';
import { legacyCatalog } from './testing/config-v1-2-17';
import { legacyPersistedIntentV1Schema } from './testing/intent-v1-2-17';

const first = { value: 'a', name: 'A', description: 'First' };
const last = { value: 'z', name: 'Z' };
const grouped = { group: 'choice:a', name: 'Family', options: [{ value: 'b', name: 'B' }] };
const unnamed = { group: 'real-empty', name: '', options: [{ value: 'e', name: 'E' }] };
const items = [first, grouped, unnamed, last];
const select = {
  id: 'm',
  category: 'model',
  name: 'Model',
  type: 'select',
  currentValue: 'b',
} as const;
const config = { availableCommands: [], options: [{ ...select, options: items }] };

it('strips a provider-supplied ungrouped marker even on an empty-title group', () => {
  const parsed = agentConfigOptionSchema.parse({
    ...select,
    options: [{ ...unnamed, ungrouped: true }],
  });
  expect(parsed.type === 'select' && parsed.options).toEqual([unnamed]);
});

it('writes downgrade-readable intents and reconciles unprojected development intents', async () => {
  const intents = createMemorySessionIntentStore();
  const h = makeAcpHarness({ intents });
  const input = makeStartInput();
  h.agent.newSession.mockResolvedValue({ sessionId: 'mixed', configOptions: config.options });
  const writer = new AcpRuntime(h.deps);
  try {
    expect(await writer.startSession(input, 'fresh')).toMatchObject({ success: true });
    await writer.stopSession(input.conversationId);
  } finally {
    await writer.dispose(); // drains pending writes
  }
  const [record] = intents.snapshot();
  const payload = persistedIntentV1Schema.parse(record.payload);
  const options = payload.presentation.lastKnownCapabilities.options;
  expect.soft(legacyPersistedIntentV1Schema.safeParse(record.payload).success).toBe(true);
  expect(options?.[0].type === 'select' && providerChoiceItems(options[0])).toEqual(items);

  // A pre-fix canary stored the provider list verbatim. Restart without waking the provider.
  const raw = {
    ...payload,
    presentation: { ...payload.presentation, lastKnownCapabilities: config },
  };
  expect(legacyPersistedIntentV1Schema.safeParse(raw).success).toBe(false);
  await intents.saveActive({ ...record, payload: raw });
  const reader = new AcpRuntime(h.deps);
  try {
    await reader.reconcile();
    const [rewritten] = intents.snapshot();
    expect(rewritten.status).toBe('suspended');
    expect.soft(legacyPersistedIntentV1Schema.safeParse(rewritten.payload).success).toBe(true);
    expect(await reader.attachSession(input)).toMatchObject({ data: { sessionId: 'mixed' } });
    const lease = reader
      .sessionLiveHost()
      .acquireState({ conversationId: input.conversationId }, 'config');
    try {
      const { data } = await (await lease.ready()).snapshot();
      const restored = sessionConfigStateSchema.parse(data).options;
      expect(restored).toEqual(options);
      expect(restored?.[0].type === 'select' && providerChoiceItems(restored[0])).toEqual(items);
    } finally {
      await lease.release();
    }
  } finally {
    await reader.dispose();
  }
});

it.each(['active', 'retained', 'subagent'] as const)(
  'publishes a %s config accepted by the released reader without losing the new presentation',
  async (kind) => {
    const snapshot = {
      state: closedSessionState,
      config,
      plan: null,
      usage: null,
      agents: [],
      terminals: [],
      mcpServers: [],
    };
    const parent = createAcpSessionLiveHost();
    const child = createAcpSubagentLiveHost(() => ({ ...snapshot, info: null }));
    const key = { conversationId: 'c', sessionId: 's' };
    const source = parent.models(key.conversationId).source;
    source.set(
      kind === 'retained'
        ? {
            kind: 'suspended',
            retained: {
              configured: {},
              lastKnownCapabilities: config,
              lastKnownMcpServers: [],
              lastKnownUsage: null,
              observedAt: null,
            },
          }
        : { kind: 'active', snapshot }
    );
    flushStateTurn();
    const lease =
      kind === 'subagent' ? child.acquireState(key, 'config') : parent.acquireState(key, 'config');
    try {
      expect(legacyCatalog.safeParse(config.options).success).toBe(false);
      const state = (await (await lease.ready()).snapshot()).data as SessionConfigState;
      const [legacy] = legacyCatalog.parse(state.options);
      expect(
        legacy.type === 'select' &&
          legacy.options.flatMap((item) => ('group' in item ? item.options : [item]))
      ).toEqual([first, ...grouped.options, ...unnamed.options, last]);
      if (legacy.type === 'select') {
        expect(new Set(legacy.options.map((item) => 'group' in item && item.group)).size).toBe(
          items.length
        );
      }
      const [option] = sessionConfigStateSchema.parse(state).options!;
      expect(option.type === 'select' && providerChoiceItems(option)).toEqual(items);
    } finally {
      await lease.release();
      await child.dispose();
      await parent.dispose();
    }
  }
);
