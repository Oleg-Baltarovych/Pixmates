// Radial menu page entry (ADR 015, plan M1-31). The window is created on open and destroyed on close by main, so the
// page lives for one menu: subscribe, draw, send the choice.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createTranslator } from '../../i18n/translator.ts';
import { menuWindowApi } from '../shared/window-api.ts';
import { MenuApp } from './MenuApp.tsx';

// `uk` until the language setting lands (M5), like main's tray.
const t = createTranslator('uk');
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <MenuApp api={menuWindowApi().menu} t={t} />
    </StrictMode>,
  );
