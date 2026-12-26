import { noopLogger, type Logger } from '@emdash/shared/logger';
import { eq } from 'drizzle-orm';
import type { StoreHandle } from '#primitives/sqlite-store/api';
import {
  automationDeploymentSchema,
  type AutomationDeployment,
  type AutomationId,
} from '../../api/deployment';
import { parseDeploymentPayload, serializeDeploymentPayload } from './payload-codecs';
import { automationDeployments } from './schema';
import type { AutomationsDb } from './store';

export type StoredAutomationDeployment = {
  deployment: AutomationDeployment;
  deployedAt: number;
};

type DeploymentRow = Pick<
  typeof automationDeployments.$inferSelect,
  'automationId' | 'enabled' | 'payload'
>;

const deploymentRowColumns = {
  automationId: automationDeployments.automationId,
  enabled: automationDeployments.enabled,
  payload: automationDeployments.payload,
};

/**
 * A deployment row whose payload cannot be read never throws: reads treat it as absent and log it
 * once, so one damaged automation cannot stop the others. The row stays until it is deployed again
 * or removed; `hasDeployment` tells it apart from a missing one.
 */
export class AutomationDeploymentStore {
  private readonly reportedDamage = new Set<AutomationId>();

  constructor(
    private readonly handle: StoreHandle<AutomationsDb>,
    private readonly logger: Logger = noopLogger
  ) {}

  upsertDeployment(deployment: AutomationDeployment, now: number): StoredAutomationDeployment {
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new RangeError(`Deployment timestamp must be a non-negative safe integer: ${now}`);
    }
    const parsed = automationDeploymentSchema.parse(deployment);
    const payload = serializeDeploymentPayload(parsed);

    return this.handle.transaction(() => {
      const existing = this.handle.db
        .select({ ...deploymentRowColumns, deployedAt: automationDeployments.deployedAt })
        .from(automationDeployments)
        .where(eq(automationDeployments.automationId, parsed.automationId))
        .get();
      // A damaged row has no revision to compare with, so any deployment replaces it.
      const current = existing ? this.readRow(existing) : null;
      if (existing && current && parsed.revision <= current.revision) {
        return { deployment: current, deployedAt: existing.deployedAt };
      }

      this.handle.db
        .insert(automationDeployments)
        .values({
          automationId: parsed.automationId,
          enabled: parsed.enabled,
          payload,
          deployedAt: now,
        })
        .onConflictDoUpdate({
          target: automationDeployments.automationId,
          set: { enabled: parsed.enabled, payload, deployedAt: now },
        })
        .run();
      this.reportedDamage.delete(parsed.automationId);
      return { deployment: parsed, deployedAt: now };
    });
  }

  getDeployment(id: AutomationId): AutomationDeployment | null {
    const row = this.handle.db
      .select(deploymentRowColumns)
      .from(automationDeployments)
      .where(eq(automationDeployments.automationId, id))
      .get();
    return row ? this.readRow(row) : null;
  }

  /** Whether a row exists, readable or not. */
  hasDeployment(id: AutomationId): boolean {
    const row = this.handle.db
      .select({ automationId: automationDeployments.automationId })
      .from(automationDeployments)
      .where(eq(automationDeployments.automationId, id))
      .get();
    return row !== undefined;
  }

  listEnabledDeployments(): AutomationDeployment[] {
    return this.handle.db
      .select(deploymentRowColumns)
      .from(automationDeployments)
      .where(eq(automationDeployments.enabled, true))
      .orderBy(automationDeployments.automationId)
      .all()
      .flatMap((row) => this.readRow(row) ?? []);
  }

  removeDeployment(id: AutomationId): void {
    this.handle.transaction(() => {
      this.handle.db
        .delete(automationDeployments)
        .where(eq(automationDeployments.automationId, id))
        .run();
      this.reportedDamage.delete(id);
    });
  }

  private readRow(row: DeploymentRow): AutomationDeployment | null {
    let reason: string;
    try {
      const deployment = parseDeploymentPayload(row.payload);
      if (deployment.automationId === row.automationId && deployment.enabled === row.enabled) {
        return deployment;
      }
      reason = 'Stored automation deployment does not match its columns';
    } catch (error: unknown) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (!this.reportedDamage.has(row.automationId)) {
      this.reportedDamage.add(row.automationId);
      this.logger.error('Skipping damaged automation deployment', {
        automationId: row.automationId,
        error: reason,
      });
    }
    return null;
  }
}
