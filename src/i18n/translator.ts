// i18next over the flat locale files, for main (tray, notices) and the React renderers (menu, M1-31). Full UI i18n
// with a language setting lands in M5; until then main and the pages use `uk`.
// Flat keys (`keySeparator: false`) so `tray.size` and `tray.size.s` can both be strings.
import i18next, { type TFunction } from 'i18next';
import en from './locales/en.json';
import uk from './locales/uk.json';

export type Locale = 'uk' | 'en';
export type MessageKey = keyof typeof uk;

export function createTranslator(lng: Locale): (key: MessageKey, values?: Record<string, string>) => string {
  const instance = i18next.createInstance();
  void instance.init({
    lng,
    fallbackLng: 'uk',
    resources: { uk: { translation: uk }, en: { translation: en } },
    keySeparator: false,
    nsSeparator: false,
    initAsync: false,
    interpolation: { escapeValue: false }, // native menus, or React text nodes (React escapes)
    returnNull: false,
  });
  const t: TFunction = instance.t;
  return (key, values) => t(key, values ?? {});
}

/** Whether `key` is a message key (both locales have the same keys: tests/unit/main/services.test.ts). */
export const isMessageKey = (key: string): key is MessageKey => Object.hasOwn(uk, key);

/** A translator from {@link createTranslator}. */
export type Translate = ReturnType<typeof createTranslator>;
