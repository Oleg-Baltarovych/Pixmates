// Settings window entry (D-37, plan M2-23): the AI section and the memory editor. Created on open, destroyed on close
// (main's `WindowManager.showSettings` focuses an open one).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { APP_LOCALE, createTranslator } from '../../i18n/translator.ts';
import { settingsWindowApi } from '../shared/window-api.ts';
import { SettingsApp } from './SettingsApp.tsx';
import { createSettings } from './store.ts';

// Main's locale (`APP_LOCALE`), like the chat and the menu.
const locale = APP_LOCALE;
const t = createTranslator(locale);
const settings = createSettings(settingsWindowApi().settings);
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <SettingsApp settings={settings} t={t} locale={locale} />
    </StrictMode>,
  );
