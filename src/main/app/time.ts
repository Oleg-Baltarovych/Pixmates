// Main's one source of the local time-zone offset the core's clock helpers take (`core/clock.ts`). Sampled per call
// for the given wall time, so a DST change or a time-zone change of the machine applies at once.

/** Local − UTC in minutes at `now` (DST-aware; the negated `Date#getTimezoneOffset`). */
export const tzOffsetMin = (now: number = Date.now()): number => -new Date(now).getTimezoneOffset();
