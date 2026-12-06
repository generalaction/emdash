import { describe, expect, it } from 'vitest';
import {
  BUNDLED_MONOSPACE_FONT_FAMILIES,
  SYSTEM_MONOSPACE_FONT_FAMILIES,
  toCssFontFamily,
} from './font-stacks';

describe('font stacks', () => {
  it('puts the system monospace font first and ends with the generic family', () => {
    expect(SYSTEM_MONOSPACE_FONT_FAMILIES[0]).toBe('ui-monospace');
    expect(SYSTEM_MONOSPACE_FONT_FAMILIES.at(-1)).toBe('monospace');
  });

  it('falls back from bundled JetBrains Mono to the system stack', () => {
    expect(BUNDLED_MONOSPACE_FONT_FAMILIES).toEqual([
      'JetBrains Mono Variable',
      'JetBrains Mono',
      ...SYSTEM_MONOSPACE_FONT_FAMILIES,
    ]);
  });

  it('quotes family names that contain spaces', () => {
    expect(toCssFontFamily(SYSTEM_MONOSPACE_FONT_FAMILIES)).toBe(
      "ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace"
    );
  });
});
