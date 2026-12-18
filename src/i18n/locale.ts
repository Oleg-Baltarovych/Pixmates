// The app's languages and the first-run pick (D-61). Pure: main passes Windows' preferred languages in.

/** The interface languages, `uk` first (the i18next fallback). */
export const LOCALES = ['uk', 'en'] as const;

export type Locale = (typeof LOCALES)[number];

/**
 * The locale for a set of BCP 47 tags, most preferred first (`app.getPreferredSystemLanguages()`): `uk` when the
 * first tag's primary subtag is `uk` (any case), else `en`. Only the first tag counts: it is the Windows display
 * language, so `['ru-RU', 'uk-UA']` gives `en` (D-61).
 */
export function localeOfLanguages(tags: readonly string[]): Locale {
  const primary = tags[0]?.split(/[-_]/, 1)[0]?.toLowerCase();
  return primary === 'uk' ? 'uk' : 'en';
}
