import { z } from 'zod';
import { defineVersionedSchema } from '#primitives/versioned-schema/api';
import { automationDeploymentSchema, type AutomationDeployment } from '../../api/deployment';
import { automationRunSchema, type AutomationRun } from '../../api/run';

/**
 * Versioned schemas validate only outside production. A wrongly shaped payload here would throw or
 * loop in the scheduler, far from the row that holds it, so these versioned schemas only settle the
 * version and `validate` checks the shape, once, in every build.
 */
const storedAutomationRunV1Schema = automationRunSchema.extend({
  version: z.literal('1'),
});

const storedAutomationRun = defineVersionedSchema()
  .initial('1', z.custom<z.infer<typeof storedAutomationRunV1Schema>>())
  .build();

const storedAutomationDeploymentV1Schema = automationDeploymentSchema.extend({
  version: z.literal('1'),
});

const storedAutomationDeployment = defineVersionedSchema()
  .initial('1', z.custom<z.infer<typeof storedAutomationDeploymentV1Schema>>())
  .build();

export function serializeRunPayload(run: AutomationRun): string {
  return storedAutomationRun.serialize({ ...run, version: '1' });
}

export function parseRunPayload(payload: string): AutomationRun {
  const result = storedAutomationRun.safeParse(parsePayload(payload, 'run'));
  if (result.status !== 'ok') {
    throw new Error(`Unable to parse stored automation run: ${describeFailure(result)}`);
  }

  const { version: _version, ...run } = validate(storedAutomationRunV1Schema, result.data, 'run');
  return run;
}

export function serializeDeploymentPayload(deployment: AutomationDeployment): string {
  return storedAutomationDeployment.serialize({ ...deployment, version: '1' });
}

export function parseDeploymentPayload(payload: string): AutomationDeployment {
  const result = storedAutomationDeployment.safeParse(parsePayload(payload, 'deployment'));
  if (result.status !== 'ok') {
    throw new Error(`Unable to parse stored automation deployment: ${describeFailure(result)}`);
  }

  const { version: _version, ...deployment } = validate(
    storedAutomationDeploymentV1Schema,
    result.data,
    'deployment'
  );
  return deployment;
}

function parsePayload(payload: string, label: string): unknown {
  try {
    return JSON.parse(payload);
  } catch (error) {
    throw new Error(`Stored automation ${label} contains invalid JSON`, { cause: error });
  }
}

function validate<T extends { version: string }>(schema: z.ZodType<T>, data: T, label: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new Error(
      `Unable to parse stored automation ${label}: ` +
        `Validation failed for version '${data.version}': ${result.error.message}`
    );
  }
  return result.data;
}

function describeFailure(
  result:
    | { status: 'needs-context'; version: string }
    | { status: 'future-version'; version: string }
    | { status: 'invalid'; reason: string }
): string {
  return result.status === 'invalid' ? result.reason : `${result.status} '${result.version}'`;
}
