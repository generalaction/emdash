import type { z } from 'zod';
import type { catalogIndexSchema, catalogSkillSchema, skillFrontmatterSchema } from './schemas';

export type SkillFrontmatter = z.infer<typeof skillFrontmatterSchema>;
export type CatalogSkill = z.infer<typeof catalogSkillSchema>;
export type CatalogIndex = z.infer<typeof catalogIndexSchema>;
