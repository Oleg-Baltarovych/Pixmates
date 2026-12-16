// i18next over the flat locale files, for main (tray, notices, lines) and the React pages. One translator per locale;
// main's current locale is `main/app/locale.ts` (D-61), the pages get it in their state.
// Flat keys (`keySeparator: false`) so `tray.size` and `tray.size.s` can both be strings.
import i18next, { type TFunction } from 'i18next';
import type { MessageKey, PluralKey } from './keys.ts';
import type { Locale } from './locale.ts';
import en from './locales/en.json' with { type: 'json' };
import uk from './locales/uk.json' with { type: 'json' };

export { isMessageKey, type MessageKey, type PluralKey } from './keys.ts';
export { LOCALES, localeOfLanguages, type Locale } from './locale.ts';

/** The pages' locale until they read it from their state (language switch LS-05; main no longer uses it). */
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
