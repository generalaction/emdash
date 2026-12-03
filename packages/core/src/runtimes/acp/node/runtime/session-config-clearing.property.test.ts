/**
 * Property: starting a session keeps exactly the saved options the provider's catalog supports.
 *
 * For every set of saved options (ids the catalog lists or not; values it accepts or not) and
 * every provider catalog (a subset of the model and effort options, or no catalog at all), after
 * a new session starts:
 * - with a catalog, the options reported cleared are exactly the saved ones the catalog does not
 *   list or whose value it rejects, and exactly the supported ones that differ from the
 *   provider's current value are sent to the provider;
 * - without a catalog, nothing is cleared.
 *
 * Guards (shown to fail when the defect is put back):
 * - 2a6765b199 (#3061) a saved option the catalog no longer lists was kept forever instead of
 *   being cleared
 */
import { peek } from '@emdash/wire/state';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { makeAcpHarness, makeStartInput } from '#runtimes/acp/node/acp-test-support';
import { AcpRuntime } from './runtime';

const CATALOG = {
  model: {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'opus',
    options: [
      { value: 'opus', name: 'Opus' },
      { value: 'sonnet', name: 'Sonnet' },
    ],
  },
  reasoning_effort: {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    category: 'thought_level',
    type: 'select',
    currentValue: 'low',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'high', name: 'High' },
    ],
  },
} as const;
type OptionId = keyof typeof CATALOG | 'collaboration_mode';

const savedArb = fc.dictionary(
  fc.constantFrom<OptionId>('model', 'reasoning_effort', 'collaboration_mode'),
  fc.constantFrom('opus', 'sonnet', 'low', 'high', 'removed', 'plan'),
  { maxKeys: 3 }
);
const catalogArb = fc.option(fc.subarray(['model', 'reasoning_effort'] as const), {
  nil: undefined,
});

describe('clearing saved options against the provider catalog (property)', () => {
  it('clears exactly the unsupported saved options when the catalog is authoritative', async () => {
    await fc.assert(
      fc.asyncProperty(savedArb, catalogArb, async (saved, catalogIds) => {
        const h = makeAcpHarness();
        h.agent.newSession.mockResolvedValueOnce({
          sessionId: 'session-1',
          ...(catalogIds
            ? { configOptions: catalogIds.map((id) => structuredClone(CATALOG[id])) }
            : {}),
        });
        const rt = new AcpRuntime(h.deps);
        try {
          const conversationId = 'conv-config';
          const started = await rt.startSession(
            makeStartInput({ conversationId, options: saved }),
            'resume'
          );
          expect(started.success).toBe(true);
          const expected: Record<string, string> = {};
          if (catalogIds) {
            for (const [id, value] of Object.entries(saved)) {
              const option = catalogIds.includes(id as never)
                ? CATALOG[id as keyof typeof CATALOG]
                : undefined;
              if (!option || !option.options.some((o) => o.value === value)) expected[id] = value;
            }
          }
          const config = peek(rt.sessionLiveModels(conversationId)!.states.config) as {
            clearedOptions?: Record<string, string>;
          };
          expect(config.clearedOptions ?? {}, JSON.stringify({ saved, catalogIds })).toEqual(
            expected
          );
          // Exactly the supported options that differ from the provider's current value are
          // applied; cleared ones never are.
          const applied = h.agent.setSessionConfigOption.mock.calls.map(
            ([request]) => `${request.configId}=${String(request.value)}`
          );
          const wanted = Object.entries(saved)
            .filter(([id, value]) => {
              if (!catalogIds?.includes(id as never)) return false;
              const option = CATALOG[id as keyof typeof CATALOG];
              return option.options.some((o) => o.value === value) && option.currentValue !== value;
            })
            .map(([id, value]) => `${id}=${value}`);
          expect([...applied].sort(), JSON.stringify({ saved, catalogIds })).toEqual(
            [...wanted].sort()
          );
        } finally {
          await rt.dispose();
        }
      })
    );
  });
});
