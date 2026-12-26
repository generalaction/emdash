import { describe, expect, it } from 'vitest';
import { BROWSER_ISOLATED_PROFILE_ID, isNamedBrowserProfileId } from '@core/primitives/browser/api';
import { browserSettingsContribution } from './settings';

describe('browserSettingsContribution', () => {
  it.each([
    ['a', true],
    ['work-2', true],
    ['a'.repeat(64), true],
    ['a'.repeat(65), false],
    ['', false],
    ['-work', false],
    ['Work', false],
    ['work\n', false],
    [BROWSER_ISOLATED_PROFILE_ID, false],
  ])('accepts %j as a stored profile id: %s', (id, accepted) => {
    const settings = {
      defaultProfileId: BROWSER_ISOLATED_PROFILE_ID,
      relaxCorsForLocalhost: false,
      profiles: [{ id, name: 'Work' }],
    };

    expect(browserSettingsContribution.schema.safeParse(settings).success).toBe(accepted);
    expect(isNamedBrowserProfileId(id)).toBe(accepted);
  });
});
