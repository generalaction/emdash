/**
 * Property test: the agent-config Wire inputs for skills accept only names that act on a direct
 * child of the skills directory. These schemas are what a remote host validates.
 *
 * Law: for every string, the `installSkill` input (as `id` and as `installId`) and the
 * `createSkill` input accept it exactly when it is a valid new skill name (`isValidSkillName`),
 * and the `removeSkill` input accepts it exactly when it is one path segment naming a folder: not
 * empty, not `.emdash`, no `/`, `\` or NUL, and not ending in a dot or a space.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isValidSkillName } from '#primitives/skills/api';
import { agentConfigContract } from './contract';

const isFolderName = (name: string) =>
  name !== '' &&
  name !== '.emdash' &&
  !/[/\\\0]/.test(name) &&
  !name.endsWith('.') &&
  !name.endsWith(' ');

const name = fc.oneof(
  fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}[a-z0-9]$/),
  fc.constantFrom(
    '',
    '.',
    '..',
    '.. ',
    '. ',
    'abc.',
    'abc ',
    '.emdash',
    '../x',
    '/etc',
    'a/b',
    'a\\b',
    'a\u0000b',
    'Bad.Name',
    'has space',
    'UPPER',
    'x'.repeat(65)
  ),
  fc.string({ maxLength: 8 }),
  fc.string({ unit: 'binary', maxLength: 6 })
);

describe('agent-config skill inputs', () => {
  it('accept a valid new name for install and create, and any folder name for remove', () => {
    fc.assert(
      fc.property(name, (value) => {
        const { installSkill, createSkill, removeSkill } = agentConfigContract;
        const byId = installSkill.input.safeParse({ skill: { id: value, skillMdContent: 'x' } });
        const byInstallId = installSkill.input.safeParse({
          skill: { id: 'catalog:x', installId: value, skillMdContent: 'x' },
        });
        const create = createSkill.input.safeParse({ name: value, description: 'd' });
        const remove = removeSkill.input.safeParse({ name: value });
        expect(byId.success).toBe(isValidSkillName(value));
        expect(byInstallId.success).toBe(isValidSkillName(value));
        expect(create.success).toBe(isValidSkillName(value));
        expect(remove.success).toBe(isFolderName(value));
      })
    );
  });
});
