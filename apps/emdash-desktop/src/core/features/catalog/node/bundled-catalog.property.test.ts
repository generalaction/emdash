/**
 * Exhaustive invariant over the bundled skills catalog (every entry is checked, so no generator
 * is needed).
 *
 * Law: for every bundled skill, the description is non-empty, is not a YAML block indicator
 * (`|`, `|-`, `|+`, `>`, `>-`, `>+`), and equals its frontmatter description; the name in the
 * frontmatter is a valid skill name; ids are unique; the source URL is on the source's GitHub
 * organisation.
 *
 * Guards:
 * - 7d253baaa5 fix(skills): correct bundled catalog metadata (#2543): `claude-api` shipped with
 *   the description "|-".
 */
import { isValidSkillName } from '@emdash/core/primitives/skills/api';
import { describe, expect, it } from 'vitest';
import bundledCatalog from './bundled-catalog.json';

const ORGS: Record<string, string> = { openai: 'openai', anthropic: 'anthropics' };

describe('bundled skills catalog', () => {
  it('has a real, consistent description and identity for every entry', () => {
    const ids = new Set<string>();
    for (const skill of bundledCatalog.skills) {
      expect(ids.has(skill.id), skill.id).toBe(false);
      ids.add(skill.id);
      expect(skill.description.trim(), skill.id).not.toBe('');
      expect(skill.description.trim(), skill.id).not.toMatch(/^[|>][+-]?$/);
      expect(skill.frontmatter.description, skill.id).toBe(skill.description);
      expect(isValidSkillName(skill.frontmatter.name), skill.id).toBe(true);
      const org = new URL(skill.sourceUrl).pathname.split('/')[1];
      expect(org, skill.id).toBe(ORGS[skill.source]);
    }
  });
});
