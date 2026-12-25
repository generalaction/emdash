import { z } from 'zod';
import { catalogIndexSchema, catalogSkillSchema, skillFrontmatterSchema } from './schemas';

export type SkillFrontmatter = z.infer<typeof skillFrontmatterSchema>;
export type CatalogSkill = z.infer<typeof catalogSkillSchema>;
export type CatalogIndex = z.infer<typeof catalogIndexSchema>;
