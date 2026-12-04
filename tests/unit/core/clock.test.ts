import { describe, expect, it } from 'vitest';
import { localDay, localDayStart, localMinuteOfDay, localMonthStart, localWeekday } from '../../../src/core/clock.ts';

describe('localDayStart (M2-23: the measured replies of the month)', () => {
  /** 2025-11-30 00:00 UTC (a whole UTC day) and an arbitrary mid-day stamp on 2025-11-30. */
  const UTC_MIDNIGHT_2025_11_30 = Date.UTC(2025, 10, 30);
  const MIDDAY_2025_11_30 = Date.UTC(2025, 10, 30, 11, 8, 43, 456);

  it('is the first ms of the local day: one ms earlier is the day before', () => {
    for (const tz of [-600, -60, 0, 120, 345, 840]) {
      for (const now of [0, UTC_MIDNIGHT_2025_11_30, MIDDAY_2025_11_30]) {
        const day = localDay(now, tz);
        const start = localDayStart(day, tz);
        expect(localDay(start, tz)).toBe(day);
        expect(localDay(start - 1, tz)).toBe(day - 1);
        expect(start).toBeLessThanOrEqual(now);
      }
    }
  });

  it('day 0 is the local midnight of 1970-01-01; a negative day lies before the epoch', () => {
    expect(localDayStart(0, 0)).toBe(0);
    expect(localDayStart(0, 120)).toBe(-120 * MINUTE_MS);
    expect(localDayStart(0, -300)).toBe(300 * MINUTE_MS);
    expect(localDayStart(-1, 0)).toBe(-DAY_MS);
    expect(localDay(localDayStart(-1, 120), 120)).toBe(-1);
  });
});

// `core/clock.ts` `localDay`: the local calendar day of the token budget (plan M2 Design → Core, D-41).

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Kyiv: UTC+3 in summer, UTC+2 in winter. */
const KYIV_SUMMER = 180;
const KYIV_WINTER = 120;

describe('localDay', () => {
  it('counts whole local days since 1970-01-01', () => {
    expect(localDay(0, 0)).toBe(0);
    expect(localDay(DAY_MS - 1, 0)).toBe(0);
    expect(localDay(DAY_MS, 0)).toBe(1);
    expect(localDay(0, -60)).toBe(-1);
  });

  it('keeps one contiguous day across the autumn DST change (offset sampled with each now)', () => {
    // 2026-10-25 01:00 UTC: Kyiv clocks go from 04:00 EEST back to 03:00 EET.
    const change = Date.UTC(2026, 9, 25, 1);
    const day = Math.floor(Date.UTC(2026, 9, 25) / DAY_MS);
    expect(localDay(change - 1, KYIV_SUMMER)).toBe(day);
    expect(localDay(change, KYIV_WINTER)).toBe(day);
  });

  it('keeps one contiguous day across the spring DST change', () => {
    // 2026-03-29 01:00 UTC: Kyiv clocks go from 03:00 EET to 04:00 EEST.
    const change = Date.UTC(2026, 2, 29, 1);
    const day = Math.floor(Date.UTC(2026, 2, 29) / DAY_MS);
    expect(localDay(change - 1, KYIV_WINTER)).toBe(day);
    expect(localDay(change, KYIV_SUMMER)).toBe(day);
  });

  it('stays exact for the largest valid Date (8.64e15 ms)', () => {
    expect(localDay(8.64e15, 0)).toBe(100_000_000);
    expect(localDay(8.64e15, KYIV_WINTER)).toBe(100_000_000);
  });

  it('returns NaN, never a day, for a non-finite now (callers validate first, as budgetVerdict does)', () => {
    expect(localDay(Number.NaN, 0)).toBeNaN();
    expect(localDay(0, Number.NaN)).toBeNaN();
  });
});

// M2-15 review: the prompt's local time and weekday come from the core clock (one place for the time math).
describe('localMinuteOfDay', () => {
  it('is the local minute since midnight, shifted by the offset, also westward and across midnight', () => {
    expect(localMinuteOfDay(Date.UTC(2026, 11, 2, 10, 5), 120)).toBe(12 * 60 + 5);
    expect(localMinuteOfDay(Date.UTC(2026, 11, 2, 2, 0), -300)).toBe(21 * 60);
    expect(localMinuteOfDay(Date.UTC(2026, 11, 2, 23, 59, 59, 999), 0)).toBe(23 * 60 + 59);
    expect(localMinuteOfDay(Date.UTC(2026, 11, 2), 0)).toBe(0);
    expect(localMinuteOfDay(-1, 0)).toBe(24 * 60 - 1);
  });
});

describe('localWeekday', () => {
  it('is 0 = Sunday … 6 = Saturday of the local day', () => {
    expect(localWeekday(0, 0)).toBe(4); // 1970-01-01 was a Thursday
    expect(localWeekday(Date.UTC(2026, 11, 2, 10), 0)).toBe(3); // a Wednesday
    expect(localWeekday(Date.UTC(2026, 11, 2, 2), -300)).toBe(2); // still Tuesday in UTC−5
    expect(localWeekday(Date.UTC(2026, 11, 6, 23), 120)).toBe(1); // Sunday 23:00 UTC is Monday in UTC+2
    expect(localWeekday(-1, 0)).toBe(3);
  });

  it('throws on a non-finite now or offset (a programming error: main samples a finite clock)', () => {
    expect(() => localWeekday(Number.NaN, 0)).toThrow(RangeError);
    expect(() => localWeekday(0, Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('localMonthStart (the month tally of ai:usage, M2-17 review)', () => {
  const dayOf = (y: number, m: number, d: number): number => Date.UTC(y, m, d) / DAY_MS;

  it('maps every day of a month to its first day, across years, leap Februaries and before 1970', () => {
    for (const [y, m] of [
      [2026, 11],
      [2024, 1],
      [2023, 1],
      [2000, 1],
      [1900, 1],
      [1969, 11],
      [2100, 0],
    ] as const) {
      const first = dayOf(y, m, 1);
      const next = dayOf(y, m + 1, 1);
      for (let day = first; day < next; day += 1)
        expect(localMonthStart(day), `${String(y)}-${String(m + 1)}`).toBe(first);
    }
  });

  it('agrees with localDay at a local midnight (Kyiv, 1 December)', () => {
    const now = Date.UTC(2026, 10, 30, 22) + 1; // 00:00:00.001 on 1 Dec in Kyiv (UTC+2)
    expect(localMonthStart(localDay(now, KYIV_WINTER))).toBe(dayOf(2026, 11, 1));
    expect(localMonthStart(localDay(now - 2, KYIV_WINTER))).toBe(dayOf(2026, 10, 1));
  });
});
