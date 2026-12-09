import { flushStateTurn } from '@emdash/wire/state';
import { expect, it } from 'vitest';
import {
  providerChoiceItems,
  sessionConfigStateSchema,
  type SessionConfigState,
} from '../../api/models/config';
import {
  closedSessionState,
  createAcpSessionLiveHost,
  createAcpSubagentLiveHost,
} from './live-models';
import { legacyCatalog } from './testing/config-v1-2-17';

const first = { value: 'a', name: 'A', description: 'First' };
const last = { value: 'z', name: 'Z' };
const grouped = { group: 'choice:a', name: 'Family', options: [{ value: 'b', name: 'B' }] };
const items = [first, grouped, last];
const select = {
  id: 'm',
  category: 'model',
  name: 'Model',
  type: 'select',
  currentValue: 'b',
} as const;
const config = { availableCommands: [], options: [{ ...select, options: items }] };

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
      ).toEqual([first, ...grouped.options, last]);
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
