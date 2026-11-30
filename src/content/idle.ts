// User-idle sensing numbers (SPEC §4.1 sleep row, rules/main.md "system every 2–5 s", plan M1-21). Data only;
// `main/sensors/idle.ts` reads them.
import type { SensingRate } from '../core/types.ts';

/**
 * `powerMonitor.getSystemIdleTime` poll period per `SetSensing.idle` rate, ms (the call answers in whole seconds).
 * - `fast` (asleep): 1 s, the call's resolution: a sleeper wakes within ≈ 1 s of the first input.
 * - `slow` (awake / hidden): 2 s. The core decides sleep from the last report whenever a timed state ends, without
 *   extrapolating, so the report may be up to this old: sleep starts ≤ 2 s after `USER_IDLE_SLEEP_MS` (5 min, < 1 %),
 *   and a user who came back moments before can be put to sleep for ≤ 2 s (+ the fast wake). One cheap call per 2 s.
 */
export const IDLE_POLL_MS = {
  fast: 1_000,
  slow: 2_000,
} as const satisfies Record<Exclude<SensingRate, 'off'>, number>;
