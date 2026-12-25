import { resultSchema } from '@emdash/shared';
import type { Result } from '@emdash/shared';
import { z } from 'zod';
import {
  dependencyStatusSchema,
  hostDependencyDescriptorSchema,
  installCommandOptionSchema,
  installMethodSchema,
} from './capability';

export type DependencyCategory = 'core' | 'agent';

export type DependencyId = string;

export const dependencyCategorySchema = z.enum(['core', 'agent']);
export const dependencyIdSchema = z.string().min(1);
export const hostElevationSchema = z.enum(['root', 'passwordless-sudo', 'unavailable']);
export type HostElevation = z.output<typeof hostElevationSchema>;

export const hostDependencyDefinitionSchema = hostDependencyDescriptorSchema.extend({
  name: z.string(),
  category: dependencyCategorySchema,
  status: z.enum(['active', 'deprecated']).default('active'),
  deprecatedAt: z.number().nullable().optional(),
});
export type HostDependencyDefinition = z.output<typeof hostDependencyDefinitionSchema>;

export const hostDependencySelectionSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('path'), path: z.string().min(1) }),
    z.object({ kind: z.literal('cli'), command: z.string().min(1) }),
  ])
  .nullable();
export type HostDependencySelection = z.output<typeof hostDependencySelectionSchema>;
export type InstallOverride = NonNullable<HostDependencySelection>;

export const pathCandidateSchema = z.object({
  command: z.string(),
  path: z.string(),
  realpath: z.string(),
  isPathDefault: z.boolean(),
});
export type PathCandidate = z.output<typeof pathCandidateSchema>;

export const resolvedHostDependencySchema = z.object({
  id: dependencyIdSchema,
  command: z.string(),
  path: z.string(),
  realpath: z.string(),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('auto') }),
    z.object({ kind: z.literal('path'), path: z.string() }),
    z.object({ kind: z.literal('cli'), command: z.string() }),
  ]),
});
export type ResolvedHostDependency = z.output<typeof resolvedHostDependencySchema>;

export const hostDependencyErrorSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('unknown-dependency'), id: dependencyIdSchema }),
  z.object({ type: z.literal('missing'), id: dependencyIdSchema }),
  z.object({ type: z.literal('stale-selection'), id: dependencyIdSchema, path: z.string() }),
  z.object({ type: z.literal('invalid-selection'), id: dependencyIdSchema, message: z.string() }),
  z.object({ type: z.literal('no-install-command'), id: dependencyIdSchema }),
  z.object({
    type: z.literal('not-detected-after-install'),
    id: dependencyIdSchema,
    output: z.string().optional(),
  }),
  z.object({ type: z.literal('no-update-command'), id: dependencyIdSchema }),
  z.object({
    type: z.literal('installer-missing'),
    id: dependencyIdSchema,
    tool: z.string().min(1),
    method: installMethodSchema,
  }),
  z.object({
    type: z.literal('permission-denied'),
    id: dependencyIdSchema,
    message: z.string(),
    output: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    canRetryWithSudo: z.boolean().optional(),
    elevatedCommand: z.string().optional(),
    interactiveCommand: z.string().optional(),
    command: z.string().optional(),
  }),
  z.object({
    type: z.literal('command-failed'),
    message: z.string(),
    output: z.string(),
    exitCode: z.number().nullable().optional(),
  }),
  z.object({ type: z.literal('io'), message: z.string() }),
]);
export type HostDependencyError = z.output<typeof hostDependencyErrorSchema>;
export type PermissionDeniedError = Extract<HostDependencyError, { type: 'permission-denied' }>;

export const hostDependencyViewSchema = z.object({
  hostId: z.string(),
  definition: hostDependencyDefinitionSchema,
  installOptions: z.array(installCommandOptionSchema),
  selection: hostDependencySelectionSchema,
  candidates: z.array(pathCandidateSchema),
  resolved: resolvedHostDependencySchema.nullable(),
  status: dependencyStatusSchema,
  checkedAt: z.number(),
  error: hostDependencyErrorSchema.optional(),
});
export type HostDependencyView = z.output<typeof hostDependencyViewSchema>;

export const hostDependencySnapshotSchema = z.object({
  hostId: z.string(),
  generation: z.number().int().nonnegative(),
  hostElevation: hostElevationSchema.nullable(),
  dependencies: z.record(dependencyIdSchema, hostDependencyViewSchema),
});
export type HostDependencySnapshot = z.output<typeof hostDependencySnapshotSchema>;

export const hostDependencyResolveResultSchema = resultSchema(
  resolvedHostDependencySchema,
  hostDependencyErrorSchema
);
export type HostDependencyResolveResult = Result<ResolvedHostDependency, HostDependencyError>;

export const hostDependencyViewResultSchema = resultSchema(
  hostDependencyViewSchema,
  hostDependencyErrorSchema
);
export type HostDependencyViewResult = Result<HostDependencyView, HostDependencyError>;

export interface HostDependencyResolver {
  resolve(
    id: DependencyId,
    selection?: HostDependencySelection
  ): Promise<HostDependencyResolveResult>;
}
