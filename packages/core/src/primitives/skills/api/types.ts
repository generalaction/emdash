export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  'allowed-tools'?: string;
}

export interface CatalogSkill {
  id: string;
  installId?: string;
  displayName: string;
  description: string;
  source: 'openai' | 'anthropic' | 'skillssh' | 'local';
  sourceUrl?: string;
  iconUrl?: string;
  brandColor?: string;
  defaultPrompt?: string;
  sourceRef?: string;
  catalogSkillId?: string;
  skillShPath?: string;
  installs?: number;
  skillMdContent?: string;
  frontmatter: SkillFrontmatter;
  installed: boolean;
  localPath?: string;
  /** Agent skill folders that link to this skill, and those left alone (a different entry). */
  agentLinks?: { linked: string[]; skipped: string[]; failed: string[] };
}

export interface CatalogIndex {
  version: number;
  lastUpdated: string;
  skills: CatalogSkill[];
}
