// The pages' translators (language switch LS-05, D-61): both locales built once per page, the one main names in the
// page's state is used, and `<html lang>` follows it (screen readers, hyphenation, font fallback).
import { useEffect } from 'react';
import { createTranslator, LOCALES, type Locale, type Translate } from '../../i18n/translator.ts';

export type Translators = Readonly<Record<Locale, Translate>>;

/** One translator per locale (two small i18next instances). */
export function createTranslators(): Translators {
  const entries = LOCALES.map((locale) => [locale, createTranslator(locale)] as const);
  // Every locale of LOCALES has an entry.
  return Object.fromEntries(entries) as Record<Locale, Translate>;
}

/** Sets `document.documentElement.lang` while `locale` is known (before the first state: the HTML's own). */
export function useDocumentLang(locale: Locale | undefined): void {
  useEffect(() => {
    if (locale !== undefined) document.documentElement.lang = locale;
  }, [locale]);
}
