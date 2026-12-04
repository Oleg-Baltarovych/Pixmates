/** Class names that are set (CSS-module lookups are `string | undefined` under `noUncheckedIndexedAccess`). */
export const cx = (...names: readonly (string | false | undefined)[]): string => names.filter(Boolean).join(' ');
