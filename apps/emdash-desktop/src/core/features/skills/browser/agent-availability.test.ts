import { describe, expect, it } from 'vitest';
import { agentAvailability } from './agent-availability';

const skill = (linked: string[], skipped: string[], failed: string[]) =>
  ({ agentLinks: { linked, skipped, failed } }) as Parameters<typeof agentAvailability>[0];

describe('agentAvailability', () => {
  it('names the agents a skill reaches', () => {
    expect(agentAvailability(skill(['~/.agents/skills', '~/.claude/skills'], [], []))).toBe(
      'Available to agents that read ~/.agents/skills and Claude Code.'
    );
  });

  it('tells an entry that is already there apart from a link that could not be made', () => {
    expect(agentAvailability(skill(['~/.agents/skills'], ['~/.claude/skills'], []))).toBe(
      'Available to agents that read ~/.agents/skills. ' +
        'Not linked in ~/.claude/skills: something with this name is there.'
    );
    expect(agentAvailability(skill([], [], ['~/.agents/skills (EACCES)']))).toBe(
      'Not linked for any agent. Could not link in ~/.agents/skills (EACCES).'
    );
  });
});
