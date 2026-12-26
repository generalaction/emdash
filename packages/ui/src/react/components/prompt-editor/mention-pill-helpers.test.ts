import { describe, expect, it } from 'vitest';
import { basename, fileIconClass } from './mention-pill-helpers';

describe('basename', () => {
  it('returns the last path segment', () => {
    expect(basename('src/components/foo.tsx')).toBe('foo.tsx');
  });

  it('returns the filename when there is no directory', () => {
    expect(basename('foo.tsx')).toBe('foo.tsx');
  });

  it('normalizes backslash separators', () => {
    expect(basename('src\\components\\bar.ts')).toBe('bar.ts');
  });

  it('returns empty string for empty input', () => {
    expect(basename('')).toBe('');
  });

  it('handles trailing slash gracefully', () => {
    // Last segment is empty — returns ''.
    expect(basename('src/components/')).toBe('');
  });
});

describe('fileIconClass', () => {
  it('resolves a TypeScript file icon', () => {
    const cls = fileIconClass('src/utils.ts');
    expect(cls).toBe('devicon-typescript-plain colored');
  });

  it('resolves a known config file by full name', () => {
    const cls = fileIconClass('package.json');
    expect(cls).toBe('devicon-npm-original-wordmark colored');
  });

  it('returns null for an unknown extension', () => {
    expect(fileIconClass('file.unknownext')).toBeNull();
  });
});
