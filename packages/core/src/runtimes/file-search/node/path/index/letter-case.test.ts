import { describe, expect, it } from 'vitest';
import { relativePath as relative } from '../../testing/paths';
import { otherLetterCases, respellLetterCase } from './letter-case';

describe('otherLetterCases', () => {
  it('pairs the two cases of a letter', () => {
    expect(otherLetterCases('f')).toEqual(['F']);
    expect(otherLetterCases('F')).toEqual(['f']);
    expect(otherLetterCases('é')).toEqual(['É']);
    expect(otherLetterCases('Ж')).toEqual(['ж']);
  });

  it('gives every form of a letter that has more than two', () => {
    expect(otherLetterCases('ς')).toEqual(['Σ', 'σ']);
    expect(otherLetterCases('σ')).toEqual(['Σ', 'ς']);
    expect(otherLetterCases('Σ')).toEqual(['ς', 'σ']);
    // The Kelvin sign folds to the Latin letter.
    expect(otherLetterCases('\u212A')).toEqual(['K', 'k']);
    expect(otherLetterCases('k')).toEqual(['K', '\u212A']);
  });

  it('gives nothing for a character without a second case', () => {
    expect(otherLetterCases('7')).toEqual([]);
    expect(otherLetterCases('-')).toEqual([]);
    expect(otherLetterCases('文')).toEqual([]);
  });

  it('leaves out a case that is another letter or more than one character', () => {
    // 'ß' upper-cases to 'SS', and the dotless 'ı' to an 'I' whose lower case is 'i'.
    expect(otherLetterCases('ß')).toEqual([]);
    expect(otherLetterCases('ı')).toEqual([]);
    expect(otherLetterCases('İ')).toEqual([]);
  });
});

describe('respellLetterCase', () => {
  it('changes the case of one letter in the last segment only', () => {
    expect(respellLetterCase(relative('src/Foo'))).toBe('src/foo');
    expect(respellLetterCase(relative('src/foo.ts'))).toBe('src/Foo.ts');
    expect(respellLetterCase(relative('Src/2024-notes'))).toBe('Src/2024-Notes');
  });

  it('is null for a name without letters', () => {
    expect(respellLetterCase(relative('src/2024'))).toBeNull();
  });
});
