// Settings window entry (D-37, plan M2-23): «General», the AI section, the memory editor and the dev companion.
// Created on open, destroyed on close (main's `WindowManager.showSettings` focuses an open one).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { LOCALES, type Locale } from '../../i18n/translator.ts';
import { createTranslators } from '../shared/locale.ts';
import { settingsWindowApi } from '../shared/window-api.ts';
import { SettingsApp } from './SettingsApp.tsx';
import { createSettings } from './store.ts';

/** Main's interface language (D-61) before the first render, so the page never flashes the other one. */
async function startLocale(api: ReturnType<typeof settingsWindowApi>['settings']): Promise<Locale> {
  try {
    const answer = await api.getLocale();
    if (answer.ok) return answer.data.locale;
    console.warn(`[settings] locale not read (${answer.code}); using ${LOCALES[0]}`);
  } catch {
    console.warn(`[settings] locale not read; using ${LOCALES[0]}`);
  }
  return LOCALES[0];
}

const api = settingsWindowApi().settings;
const translators = createTranslators();
const root = document.getElementById('root');
if (root) {
  const element = root;
  void startLocale(api).then((locale) => {
    const settings = createSettings(api, { locale });
    createRoot(element).render(
      <StrictMode>
        <SettingsApp settings={settings} translators={translators} />
      </StrictMode>,
    );
  });
}
