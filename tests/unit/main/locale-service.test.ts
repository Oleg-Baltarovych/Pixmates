// Language switch LS-03 (D-61): main's one locale — the stored choice, else the Windows language detected once — and a
// stable translator that follows a switch without being rebuilt.
import { describe, expect, it, vi } from 'vitest';
import { createLocaleService, systemLocale } from '../../../src/main/app/locale.ts';
import type { Locale } from '../../../src/main/i18n.ts';

const fakeSettings = (locale: Locale | null) => {
  let stored = locale;
  const set = vi.fn((change: { locale?: Locale | null }) => {
    if (change.locale !== undefined) stored = change.locale;
  });
  return { settings: { get: () => ({ locale: stored }), set }, set };
};

const service = (stored: Locale | null, detected: Locale = 'en', override?: Locale) => {
  const { settings, set } = fakeSettings(stored);
  const detect = vi.fn(() => ({ locale: detected, source: 'system' as const }));
  const log = vi.fn<(line: string) => void>();
  return { locale: createLocaleService({ settings, detect, log, override }), set, detect, log };
};

describe('createLocaleService', () => {
  it('the stored choice wins over the detected language, and Windows is never asked then', () => {
    const { locale, detect } = service('uk', 'en');
    expect(locale.current()).toBe('uk');
    expect(detect).not.toHaveBeenCalled();
  });

  it('no choice yet: the detected language, detected once', () => {
    const { locale, detect } = service(null, 'en');
    expect(locale.current()).toBe('en');
    expect(locale.current()).toBe('en');
    expect(detect).toHaveBeenCalledOnce();
  });

  it('t follows set() without being rebuilt', () => {
    const { locale } = service('uk');
    const { t } = locale;
    expect(t('tray.quit')).toBe('Вийти');
    locale.set('en');
    expect(locale.t).toBe(t);
    expect(t('tray.quit')).toBe('Quit');
    expect(t('hotkey.conflict', { accelerator: 'Ctrl+Alt+P' })).toContain('Ctrl+Alt+P');
  });

  it('set() writes the setting, answers the current locale and notifies each listener once per change', () => {
    const { locale, set, log } = service('uk');
    const listener = vi.fn();
    locale.onChange(listener);
    expect(locale.set('en')).toBe('en');
    expect(set).toHaveBeenCalledWith({ locale: 'en' });
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith('en');
    expect(log).toHaveBeenCalledWith('[i18n] locale set en');
    locale.set('en');
    expect(listener).toHaveBeenCalledOnce();
    locale.set('uk');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('choosing the detected language still stores it (the choice then persists over a Windows change)', () => {
    const { locale, set } = service(null, 'en');
    const listener = vi.fn();
    locale.onChange(listener);
    locale.set('en');
    expect(set).toHaveBeenCalledWith({ locale: 'en' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('an unsubscribed listener is not called', () => {
    const { locale } = service('uk');
    const listener = vi.fn();
    const off = locale.onChange(listener);
    off();
    locale.set('en');
    expect(listener).not.toHaveBeenCalled();
  });

  it('a listener that throws does not stop the others', () => {
    const { locale, log } = service('uk');
    const after = vi.fn();
    locale.onChange(() => {
      throw new Error('boom');
    });
    locale.onChange(after);
    locale.set('en');
    expect(after).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('[i18n] locale listener failed (Error)');
  });

  it.each([
    ['uk', null, 'uk (stored)'],
    [null, 'en', 'en (system)'],
  ] as const)('start() logs the code and its source once (stored %s)', (stored, detected, line) => {
    const { locale, log } = service(stored, detected ?? 'uk');
    locale.start();
    expect(log.mock.calls).toEqual([[`[i18n] locale ${line}`]]);
  });

  it('a dev override (capture) is current in memory only and never written', () => {
    const { locale, set, log } = service('uk', 'uk', 'en');
    expect(locale.current()).toBe('en');
    expect(locale.t('tray.quit')).toBe('Quit');
    locale.start();
    expect(log).toHaveBeenCalledWith('[i18n] locale en (override)');
    expect(set).not.toHaveBeenCalled();
  });
});

describe('systemLocale', () => {
  const api = (preferred: () => string[], appLocale: () => string) => ({
    getPreferredSystemLanguages: preferred,
    getLocale: appLocale,
  });

  it('the first preferred system language decides', () => {
    expect(
      systemLocale(
        api(
          () => ['uk-UA', 'en-US'],
          () => 'en-US',
        ),
      ),
    ).toEqual({ locale: 'uk', source: 'system' });
    expect(
      systemLocale(
        api(
          () => ['ru-RU', 'uk-UA'],
          () => 'uk',
        ),
      ),
    ).toEqual({ locale: 'en', source: 'system' });
  });

  it("an empty or throwing list falls back to Chromium's app locale", () => {
    expect(
      systemLocale(
        api(
          () => [],
          () => 'uk',
        ),
      ),
    ).toEqual({ locale: 'uk', source: 'fallback' });
    const throwing = () => {
      throw new Error('no');
    };
    expect(systemLocale(api(throwing, () => 'en-US'))).toEqual({ locale: 'en', source: 'fallback' });
  });

  it('both failing gives en', () => {
    const throwing = () => {
      throw new Error('no');
    };
    expect(systemLocale(api(throwing, throwing))).toEqual({ locale: 'en', source: 'fallback' });
    expect(
      systemLocale(
        api(
          () => [],
          () => '',
        ),
      ),
    ).toEqual({ locale: 'en', source: 'fallback' });
  });
});
