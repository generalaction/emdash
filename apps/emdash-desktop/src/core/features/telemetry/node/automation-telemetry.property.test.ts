/**
 * Property: for every created automation, whatever its conversation config holds (none, no
 * prompt, a blank or any prompt, any provider string), `automation:created` captures exactly one
 * `automation_created` event without throwing, and `has_initial_prompt` says whether the prompt
 * has text.
 *
 * Guards (each fails with the defect put back):
 * - db91880011 (#2649) creating an automation whose conversation config had no prompt threw
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import type { AutomationsService } from '@core/features/automations/api/node/automations-service';
import type { Automation } from '@core/primitives/automations/api';
import type { TelemetryService } from '@core/primitives/telemetry/api/telemetry';
import { installAutomationTelemetry } from './automation-telemetry';

type Handler = (value: unknown) => void;

describe('automation telemetry', () => {
  it('captures one automation_created event for every automation', () => {
    const handlers = new Map<string, Handler>();
    const service = {
      on: (name: string, handler: Handler) => {
        handlers.set(name, handler);
        return () => {};
      },
    } as unknown as AutomationsService;
    const capture = vi.fn();
    installAutomationTelemetry({ capture } as unknown as TelemetryService, service);
    const created = handlers.get('automation:created')!;

    const conversationConfig = fc.option(
      fc.record(
        {
          provider: fc.oneof(fc.constantFrom('claude', 'codex', 'not-a-provider'), fc.string()),
          prompt: fc.oneof(
            fc.constant(undefined),
            fc.constant(null),
            fc.string(),
            fc.constantFrom('', '   ', '\n\t', 'Fix the bug')
          ),
        },
        { requiredKeys: [] }
      ),
      { nil: undefined }
    );

    fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        fc.boolean(),
        conversationConfig,
        (id, projectId, enabled, config) => {
          capture.mockClear();
          const automation = { id, projectId, enabled, conversationConfig: config };
          expect(() => created(automation as unknown as Automation)).not.toThrow();
          expect(capture).toHaveBeenCalledTimes(1);
          const [event, props] = capture.mock.calls[0] as [string, Record<string, unknown>];
          expect(event).toBe('automation_created');
          const prompt = config?.prompt;
          expect(props.has_initial_prompt).toBe(typeof prompt === 'string' && prompt.trim() !== '');
          expect(props).toMatchObject({ automation_id: id, project_id: projectId, enabled });
        }
      )
    );
  });
});
