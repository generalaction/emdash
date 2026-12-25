/**
 * Simple telemetry client for the browser side.
 * Captures events and sends them to the main process over the wire.
 */
import type { ContractClient } from '@emdash/wire/rpc';
import type { TelemetryEvent, TelemetryProperties } from '@core/primitives/telemetry/api/telemetry';
import { telemetryContract, telemetryDomain } from '@core/primitives/telemetry/api/wire-contract';
import { focusTracker } from '@core/primitives/telemetry/browser/focus-tracker';
import { domainClient } from '@core/primitives/wire/browser/connection';
import { getTelemetryScope } from './telemetry-scope';

export type TelemetryClient = ContractClient<typeof telemetryContract>;

export function getTelemetryClient(): Promise<TelemetryClient> {
  return domainClient<TelemetryClient>(telemetryDomain, telemetryContract);
}

async function captureWithProps(event: TelemetryEvent, properties?: Record<string, unknown>) {
  const client = await getTelemetryClient();
  await client.capture({
    event,
    properties: { ...(properties ?? {}), ...getTelemetryScope() },
  });
}

export function captureTelemetry<E extends TelemetryEvent>(
  event: E,
  properties?: TelemetryProperties<E>
): void {
  void captureWithProps(event, {
    ...focusTracker.getContext(),
    ...(properties as Record<string, unknown> | undefined),
  }).catch(() => {
    // Telemetry failures never break the app
  });
}

focusTracker.setTransitionEmitter((properties) => {
  captureTelemetry('focus_changed', properties);
});
