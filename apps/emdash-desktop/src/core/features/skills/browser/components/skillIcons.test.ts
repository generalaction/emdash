import { describe, expect, it } from 'vitest';
import { resolveSkillIcon } from './skillIcons';

describe('resolveSkillIcon', () => {
  it('loads bundled icons', () => {
    // One from each icon folder: MCP servers and skills.
    expect(resolveSkillIcon('figma', 'openai')).toContain('<svg');
    expect(resolveSkillIcon('frontend-design', 'anthropic')).toContain('<svg');
  });

  it('has no icon for an unknown local skill', () => {
    expect(resolveSkillIcon('my-own-skill', 'local')).toBeUndefined();
  });
});
