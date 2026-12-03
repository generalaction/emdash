// Law: in every local time zone, for every bare SQLite timestamp "YYYY-MM-DD HH:mm:ss", parseTimestamp
// returns that instant read as UTC; a string that already carries `Z` or an offset keeps its own zone.
//
// Guards:
// - 8c73e586ee (#1332) the sidebar task timer and commit times were off by the local UTC offset,
//   because bare SQLite timestamps were parsed as local time
// (4a6c9470a3, also in #1332, only undid part of 8c73e586ee before merge; it is not claimed.)
//
// CI and most dev machines run in UTC, where the bug is invisible, so the property switches the
// process time zone (Node re-reads `process.env.TZ` on assignment) and restores it afterwards.
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { parseTimestamp } from './parse-timestamp';

const originalTz = process.env.TZ;
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const zones = fc.constantFrom(
  'America/New_York',
  'Asia/Kolkata',
  'Pacific/Chatham',
  'Europe/Berlin',
  'America/St_Johns'
);
const parts = fc.record({
  year: fc.integer({ min: 1971, max: 2099 }),
  month: fc.integer({ min: 1, max: 12 }),
  day: fc.integer({ min: 1, max: 28 }),
  hour: fc.integer({ min: 0, max: 23 }),
  minute: fc.integer({ min: 0, max: 59 }),
  second: fc.integer({ min: 0, max: 59 }),
});
const pad = (value: number, width = 2) => String(value).padStart(width, '0');
type Parts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};
const bare = (p: Parts) =>
  `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
const utc = (p: Parts) => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);

describe('parseTimestamp (property)', () => {
  it('for every time zone and bare SQLite timestamp, the result is that wall time in UTC', () => {
    fc.assert(
      fc.property(zones, parts, (zone, p) => {
        process.env.TZ = zone;
        expect(parseTimestamp(bare(p))?.getTime()).toBe(utc(p));
      })
    );
  });

  it('for every time zone, a timestamp with Z or an explicit offset keeps its own zone', () => {
    fc.assert(
      fc.property(
        zones,
        parts,
        fc.constantFrom('Z', '+00:00', '+05:30', '+13:45'),
        (zone, p, suffix) => {
          process.env.TZ = zone;
          const iso = `${bare(p).replace(' ', 'T')}${suffix}`;
          expect(parseTimestamp(iso)?.getTime()).toBe(new Date(iso).getTime());
        }
      )
    );
  });
});
