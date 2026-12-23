import { describe, expect, it } from 'vitest';
import {
  isSkillFolderName,
  isValidSkillName,
  parseFrontmatter,
  skillNameProblem,
} from './validation';

describe('parseFrontmatter', () => {
  it('parses single-line quoted values', () => {
    const { frontmatter } = parseFrontmatter(`---
name: "review"
description: "Review code changes"
---

# Review
`);

    expect(frontmatter).toEqual({
      name: 'review',
      description: 'Review code changes',
      license: undefined,
      compatibility: undefined,
      'allowed-tools': undefined,
    });
  });

  it('parses literal block descriptions without exposing the YAML marker', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: |
  Edit documentation.
  Keep the prose direct.
---

# Docs
`);

    expect(frontmatter.description).toBe('Edit documentation.\nKeep the prose direct.');
  });

  it('parses folded block descriptions as display-friendly text', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: >
  Edit documentation.
  Keep the prose direct.
---

# Docs
`);

    expect(frontmatter.description).toBe('Edit documentation. Keep the prose direct.');
  });

  it('parses a description that starts on the line after its key', () => {
    const { frontmatter } = parseFrontmatter(`---
name: composition-patterns
description:
  Patterns that scale. Use when: refactoring components,
  or designing reusable APIs.
license: MIT
---
`);

    expect(frontmatter.description).toBe(
      'Patterns that scale. Use when: refactoring components, or designing reusable APIs.'
    );
    expect(frontmatter.license).toBe('MIT');
  });

  it.each([
    [
      'plain',
      'Scan skills for "issues",\n  or audit a skill.',
      'Scan skills for "issues", or audit a skill.',
    ],
    ['double-quoted', '"Scan \\"skills\\",\r\n\r\n  or audit."', 'Scan "skills", or audit.'],
    ['single-quoted', "'Scan it''s\n    skills.'", "Scan it's skills."],
  ])('joins a %s description that continues on indented lines', (_, value, expected) => {
    const { frontmatter } = parseFrontmatter(
      `---\nname: scanner\ndescription: ${value}\nlicense: MIT\n---\n`
    );

    expect(frontmatter.description).toBe(expected);
    expect(frontmatter.license).toBe('MIT');
  });

  it.each([
    ['a double-quoted value', '"Review code"\n  # Author note', 'Review code'],
    ['a single-quoted value', "'Review code'\n  # Author note", 'Review code'],
    ['a plain value', 'Review code\n  # Author note', 'Review code'],
    ['the key', '\n  # Author note\n  Review code', 'Review code'],
  ])('skips a comment line after %s', (_, value, expected) => {
    const { frontmatter } = parseFrontmatter(
      `---\nname: review\ndescription: ${value}\nlicense: MIT\n---\n`
    );

    expect(frontmatter.description).toBe(expected);
    expect(frontmatter.license).toBe('MIT');
  });

  it('keeps a line starting with "#" inside a quoted value', () => {
    const { frontmatter } = parseFrontmatter(
      '---\nname: review\ndescription: "Fixes issue\n  #42 and \\"others\\""\n---\n'
    );

    expect(frontmatter.description).toBe('Fixes issue #42 and "others"');
  });

  it('decodes line breaks and tabs in double-quoted values', () => {
    const { frontmatter } = parseFrontmatter(
      String.raw`---
name: sdk
description: "First line\nSecond\tline in C:\\new"
---
`
    );

    expect(frontmatter.description).toBe('First line\nSecond\tline in C:\\new');
  });

  it('keeps nested keys and lists out of the top-level fields', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: Edit documentation.
allowed-tools:
  - Read
metadata:
  name: nested
  description: Nested description
---
`);

    expect(frontmatter.name).toBe('docs');
    expect(frontmatter.description).toBe('Edit documentation.');
    expect(frontmatter['allowed-tools']).toBe('');
  });

  it('continues parsing fields after a block scalar', () => {
    const { frontmatter } = parseFrontmatter(`---
name: docs
description: |-
  Edit documentation.
license: MIT
---

# Docs
`);

    expect(frontmatter.description).toBe('Edit documentation.');
    expect(frontmatter.license).toBe('MIT');
  });
});

describe('isValidSkillName', () => {
  it('accepts valid 1-char, 2-char, hyphenated, and 64-char names', () => {
    for (const name of ['a', '0', 'ab', 'my-skill-1', 'a'.repeat(64)]) {
      expect(isValidSkillName(name)).toBe(true);
    }
  });

  it('rejects trailing hyphens, leading hyphens, double hyphens, empty, and >64-char names', () => {
    for (const name of [
      '',
      '-',
      '-a',
      'a-',
      'foo-',
      'a-b-',
      'a--b',
      'a'.repeat(62) + '-',
      'a'.repeat(63) + '-',
      'a'.repeat(65),
    ]) {
      expect(isValidSkillName(name)).toBe(false);
    }
  });
});

describe('isSkillFolderName', () => {
  it('rejects unpaired UTF-16 surrogates before filesystem calls', () => {
    expect(isSkillFolderName(String.fromCharCode(0xd800))).toBe(false);
    expect(isSkillFolderName(`ok${String.fromCharCode(0xdc00)}`)).toBe(false);
    expect(isSkillFolderName(`ok${String.fromCodePoint(0x1f600)}`)).toBe(true);
  });
});

describe('skillNameProblem', () => {
  it('explains Windows device names, including extensions and trailing dots', () => {
    for (const name of [
      'con',
      'nul',
      'aux',
      'prn',
      'com1',
      'lpt9',
      'con.txt',
      'nul.',
      'Lpt1.tar.gz',
    ]) {
      expect(skillNameProblem(name)).toBe('This name is reserved by Windows.');
    }
  });

  it('explains invalid syntax and accepts a valid name', () => {
    expect(skillNameProblem('Bad Name')).toBe(
      'Name must be lowercase letters, numbers, and hyphens (1-64 chars).'
    );
    expect(skillNameProblem('a')).toBeNull();
    expect(skillNameProblem('console')).toBeNull();
  });

  it('keeps the confirmed reserved and allowed forms', () => {
    for (const name of [
      'con',
      'CON',
      'con.txt',
      'nul.',
      'aux ',
      'Lpt1.tar.gz',
      'con. ',
      'com9..',
    ]) {
      expect(skillNameProblem(name), name).toBe('This name is reserved by Windows.');
    }
    for (const name of ['console', 'com10', 'auxiliary', 'com0', 'lpt']) {
      expect(skillNameProblem(name), name).not.toBe('This name is reserved by Windows.');
    }
  });

  it('handles a 100,000-character name of con and spaces', () => {
    expect(skillNameProblem(`con${' '.repeat(100_000)}x`)).toBe(
      'Name must be lowercase letters, numbers, and hyphens (1-64 chars).'
    );
    expect(skillNameProblem(`con${' '.repeat(100_000)}`)).not.toBeNull();
  });
});
