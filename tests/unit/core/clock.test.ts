import { describe, expect, it } from 'vitest';
import { localDay } from '../../../src/core/clock.ts';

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
