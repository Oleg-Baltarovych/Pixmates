// Main's one interface locale (plan language switch LS-03, D-61): the choice stored in settings, else the Windows
// display language detected once per start. `t` is a stable delegating translator: every consumer keeps the function
// it got (tray, template / notice lines, dev companion) and reads the current locale at each call, so a switch applies
// from the next line on without a restart. Listeners (tray tooltip, chat state push) fire once per real change.
import { createTranslator, localeOfLanguages, type Locale, type Translate } from '../i18n.ts';

/** Where the locale came from, for the start log line. */
export type LocaleSource = 'stored' | 'system' | 'fallback' | 'override';

export interface DetectedLocale {
  readonly locale: Locale;
  readonly source: 'system' | 'fallback';
}

export interface LocaleService {
  readonly current: () => Locale;
  /** Always the same function: it translates with the locale current at the call. */
  readonly t: Translate;
  /** Stores the choice (it then persists over a Windows change) and answers the locale now current. */
  set(locale: Locale): Locale;
  /** Called with the new locale after each change; returns the unsubscribe. */
  onChange(listener: (locale: Locale) => void): () => void;
  /** Logs the locale and its source once (call in `ready`). */
  start(): void;
}

export interface LocaleServiceOptions {
  readonly settings: {
    get(): { readonly locale: Locale | null };
    set(change: { locale: Locale }): void;
  };
  /** Windows' language, asked lazily (after `ready`) and once; never when a choice is stored. */
  readonly detect: () => DetectedLocale;
  readonly log: (line: string) => void;
  /** Dev `--capture-locale`: current in memory only, never written. */
  readonly override?: Locale | undefined;
}

export function createLocaleService({ settings, detect, log, override }: LocaleServiceOptions): LocaleService {
  let detected: DetectedLocale | undefined;
  const detectOnce = (): DetectedLocale => (detected ??= detect());
  const resolve = (): { locale: Locale; source: LocaleSource } => {
    if (override !== undefined) return { locale: override, source: 'override' };
    const stored = settings.get().locale;
    if (stored !== null) return { locale: stored, source: 'stored' };
    return detectOnce();
  };
  const current = (): Locale => resolve().locale;

  const translators = new Map<Locale, Translate>();
  const translatorOf = (locale: Locale): Translate => {
    let translator = translators.get(locale);
    if (translator === undefined) {
      translator = createTranslator(locale);
      translators.set(locale, translator);
    }
    return translator;
  };
  const t: Translate = (key, values) => translatorOf(current())(key, values);

  const listeners = new Set<(locale: Locale) => void>();
  return {
    current,
    t,
    set(locale) {
      const before = current();
      settings.set({ locale });
      const after = current();
      if (after !== before) {
        log(`[i18n] locale set ${after}`);
        for (const listener of [...listeners]) {
          try {
            listener(after);
          } catch (error) {
            log(`[i18n] locale listener failed (${error instanceof Error ? error.name : 'unknown'})`);
          }
        }
      }
      return after;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start() {
      const { locale, source } = resolve();
      log(`[i18n] locale ${locale} (${source})`);
    },
  };
}

/** The part of Electron's `app` that knows the user's languages (both need `ready`). */
export interface LanguageApi {
  /** Most preferred first, with region when there is one (`['uk-UA', 'en-US']`). */
  getPreferredSystemLanguages(): string[];
  /** Chromium's app locale: one of the shipped paks (`en-US`, `uk`). */
  getLocale(): string;
}

/**
 * The first-run locale from Windows (D-61): the first preferred system language; if that list is empty or throws,
 * Chromium's app locale; if that fails too, `en`.
 */
export function systemLocale(api: LanguageApi): DetectedLocale {
  const preferred = attempt(() => api.getPreferredSystemLanguages());
  if (preferred !== undefined && preferred.length > 0) {
    return { locale: localeOfLanguages(preferred), source: 'system' };
  }
  const appLocale = attempt(() => api.getLocale());
  return { locale: localeOfLanguages(appLocale === undefined ? [] : [appLocale]), source: 'fallback' };
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
