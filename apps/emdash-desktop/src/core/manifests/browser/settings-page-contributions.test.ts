import { describe, expect, it } from 'vitest';
import { settingsPageTabSchema } from '@core/features/settings/contributions/views';
import { settingsPageContributions } from './settings-page-contributions';

describe('settings page contribution manifest', () => {
  it('defines each internal settings tab once and in schema order', () => {
    const ids = settingsPageContributions.map(({ id }) => id);

    expect(ids).toEqual(settingsPageTabSchema.options);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
