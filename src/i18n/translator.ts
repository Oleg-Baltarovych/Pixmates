// i18next over the flat locale files, for main (tray, notices) and the React renderers (menu, M1-31). Full UI i18n
// with a language setting lands in M5; until then main and the pages use `uk`.
// Flat keys (`keySeparator: false`) so `tray.size` and `tray.size.s` can both be strings.
import i18next, { type TFunction } from 'i18next';
import type { MessageKey, PluralKey } from './keys.ts';
import type { Locale } from './locale.ts';
import en from './locales/en.json' with { type: 'json' };
import uk from './locales/uk.json' with { type: 'json' };

export { isMessageKey, type MessageKey, type PluralKey } from './keys.ts';
export { LOCALES, localeOfLanguages, type Locale } from './locale.ts';

/**
 * The one locale main and every page use until the language setting lands (M5). One value, so a line main fills (a
 * notice, the first-run welcome's `line.<id>.welcome`) and the page's own text around it (headings, hints) never mix.
 */
export const APP_LOCALE: Locale = 'uk';

/** Values to interpolate; a `PluralKey` needs a numeric `count` (it picks the plural form). */
export type MessageValues = Readonly<Record<string, string | number>>;

export function createTranslator(lng: Locale): (key: MessageKey | PluralKey, values?: MessageValues) => string {
  const instance = i18next.createInstance();
  void instance.init({
    lng,
    fallbackLng: 'uk',
    resources: { uk: { translation: uk }, en: { translation: en } },
    keySeparator: false,
    nsSeparator: false,
    initAsync: false,
    // escapeValue false: native menus, or React text nodes (React escapes). skipOnVariables: a value is inserted as
    // is, never read again for `{{…}}` or `$t(…)` (a code block's language comes from model text).
    interpolation: { escapeValue: false, skipOnVariables: true },
    returnNull: false,
  });
  const t: TFunction = instance.t;
  return (key, values) => t(key, values ?? {});
}

/** A translator from {@link createTranslator}. */
export type Translate = ReturnType<typeof createTranslator>;
