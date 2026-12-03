/**
 * Property test: the skills Wire procedures pass on only plain skill names.
 *
 * Law: for every string used as a skill name, `install`, `remove` and `create` either reject it
 * without reaching the host runtime, or the name is one plain path segment
 * (`isValidSkillName`) and the call is forwarded unchanged.
 */
import { hostRef } from '@emdash/core/primitives/host/api';
import { isValidSkillName } from '@emdash/core/primitives/skills/api';
import { ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createSkillsWireController } from './wire-controller';

const host = hostRef('remote', 'ssh-1');

const skillName = fc.oneof(
  fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}[a-z0-9]$/),
  fc.constantFrom('', '.', '..', '../x', '/etc', 'a/b', 'a\\b', 'a\u0000b', 'A', 'x'.repeat(65)),
  fc.string({ maxLength: 8 }),
  fc.string({ unit: 'binary', maxLength: 6 })
);

function setup() {
  const agentConfig = {
    installSkill: vi.fn(async () => ok({ skills: [] })),
    removeSkill: vi.fn(async () => ok({ skills: [] })),
    createSkill: vi.fn(async () => ok({ skills: [] })),
  };
  const client = vi.fn(async () => ok({ agentConfig }));
  const controller = createSkillsWireController({ runtimes: { client } as never });
  return { controller, agentConfig };
}

describe('skills Wire procedures', () => {
  it('forward only plain skill names', async () => {
    await fc.assert(
      fc.asyncProperty(
        skillName,
        fc.constantFrom('install', 'installById', 'remove', 'create'),
        async (name, op) => {
          const { controller, agentConfig } = setup();
          const call =
            op === 'install'
              ? controller.call('install', { host, skill: { id: name, skillMdContent: 'x' } })
              : op === 'installById'
                ? controller.call('install', {
                    host,
                    skill: { id: 'catalog:x', installId: name, skillMdContent: 'x' },
                  })
                : op === 'remove'
                  ? controller.call('remove', { host, name })
                  : controller.call('create', { host, name, description: 'd' });
          const result = (await call.catch(() => ({ success: false }))) as { success: boolean };
          const forwarded =
            agentConfig.installSkill.mock.calls.length +
            agentConfig.removeSkill.mock.calls.length +
            agentConfig.createSkill.mock.calls.length;
          if (isValidSkillName(name)) {
            expect(forwarded).toBe(1);
          } else {
            expect(result.success).toBe(false);
            expect(forwarded).toBe(0);
          }
        }
      )
    );
  });
});
