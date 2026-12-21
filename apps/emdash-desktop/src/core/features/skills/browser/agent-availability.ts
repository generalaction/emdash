import type { CatalogSkill } from '@emdash/core/primitives/skills/api';

/** Where a skill was linked for agents, where an existing entry was kept, and what failed. */
export function agentAvailability(skill: CatalogSkill | undefined): string {
  if (!skill) return 'Not linked for any agent.';
  if (skill.agentLinks === undefined)
    return 'Agent linking is unavailable from this workspace server. Update the workspace server to enable agent linking.';
  const { linked = [], skipped = [], failed = [] } = skill.agentLinks;
  const names = linked.map((l) =>
    l === '~/.claude/skills' ? 'Claude Code' : `agents that read ${l}`
  );
  return [
    names.length ? `Available to ${names.join(' and ')}.` : 'Not linked for any agent.',
    skipped.length
      ? `Not linked in ${skipped.join(' and ')}: something with this name is there.`
      : '',
    failed.length ? `Could not link in ${failed.join(' and ')}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}
