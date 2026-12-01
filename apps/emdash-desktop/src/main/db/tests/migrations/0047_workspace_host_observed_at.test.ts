import { openFixture } from '@tooling/utils/db';
import { expect, it } from 'vitest';

it('preserves legacy workspace observations and leaves the new host stamp unset', async () => {
  const fixture = await openFixture('pre-0047');
  try {
    const row = fixture.sqlite
      .prepare(
        `SELECT observed_at, host_observed_at FROM workspaces WHERE path = '/srv/repos/remote-api'`
      )
      .get();

    expect(row).toEqual({ observed_at: 1780315200000, host_observed_at: null });
  } finally {
    fixture.close();
  }
});
