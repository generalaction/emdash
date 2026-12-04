/**
 * Property test: the skills Wire procedures pass on only names that stay one path segment.
 *
 * Law: for every string used as a skill name, `install` and `create` forward it exactly when it is
 * a valid new skill name (`isValidSkillName`), and `remove` forwards it exactly when it names a
 * direct child folder (one segment, not empty or `.emdash`, no separator or NUL, not ending in a
 * dot or a space), so every folder the skills list shows, such as `Bad.Name`, can be removed.
 * Otherwise the call is rejected without reaching the host runtime.
 */
import { hostRef } from '@emdash/core/primitives/host/api';
import { isValidSkillName } from '@emdash/core/primitives/skills/api';
import { ok } from '@emdash/shared';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createSkillsWireController } from './wire-controller';

const host = hostRef('remote', 'ssh-1');

const isFolderName = (name: string) =>
  name !== '' &&
  name !== '.emdash' &&
  !/[/\\\0]/.test(name) &&
  !name.endsWith('.') &&
  !name.endsWith(' ');

const skillName = fc.oneof(
  fc.constantFrom('con', 'nul', 'aux', 'prn', 'com1', 'lpt9', 'CON', 'con.txt', 'nul.', 'aux '),
  fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}[a-z0-9]$/),
  fc.constantFrom('', '.', '..', '../x', '/etc', 'a/b', 'a\\b', 'a\u0000b', 'A', 'x'.repeat(65)),
  fc.constantFrom('Bad.Name', 'UPPER', 'has space', '.emdash', 'C:', '...', '.. ', 'abc.', 'abc '),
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
  it('forward only one-segment names: a valid new name, or any existing folder to remove', async () => {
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
          if (op === 'remove' ? isFolderName(name) : isValidSkillName(name)) {
            expect(forwarded).toBe(1);
          } else {
            expect(result.success).toBe(false);
            expect(forwarded).toBe(0);
          }
        }
      )
    );
  });

  it('says a Windows device name is reserved, for install, install by id and create', async () => {
    for (const name of ['con', 'NUL', 'aux.txt', 'com1', 'lpt9.']) {
      const { controller } = setup();
      for (const call of [
        controller.call('install', { host, skill: { id: name, skillMdContent: 'x' } }),
        controller.call('install', {
          host,
          skill: { id: 'catalog:x', installId: name, skillMdContent: 'x' },
        }),
        controller.call('create', { host, name, description: 'd' }),
      ]) {
        const result = (await call) as { success: boolean; error?: { message: string } };
        expect(result.success).toBe(false);
        expect(result.error?.message).toBe(`Invalid skill name: "${name}" (reserved by Windows)`);
      }
    }
  });
});
