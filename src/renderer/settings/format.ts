// Number formats of the settings page: token counts, USD amounts and times in the page's locale (Intl, no
// concatenation).
import type { Locale } from '../../i18n/translator.ts';

const MICRO_PER_USD = 1_000_000;
/** Amounts under a cent keep more digits (a Haiku message costs a fraction of a cent). */
const CENT = 0.01;
const SMALL_DIGITS = 4;
const DIGITS = 2;

export const formatCount = (locale: Locale, n: number): string => new Intl.NumberFormat(locale).format(n);

export function formatUsd(locale: Locale, usd: number): string {
  const digits = usd !== 0 && usd < CENT ? SMALL_DIGITS : DIGITS;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    currencyDisplay: 'narrowSymbol',
    minimumFractionDigits: usd === 0 ? 0 : DIGITS,
    maximumFractionDigits: digits,
  }).format(usd);
}

export const formatMicroUsd = (locale: Locale, micro: number): string => formatUsd(locale, micro / MICRO_PER_USD);

/**
 * A wall time, always with its date (M4-24: absolute, so the page needs no clock while it renders and a time shown
 * yesterday never reads as today's).
 */
export function formatWhen(locale: Locale, at: number): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(
    at,
  );
}
