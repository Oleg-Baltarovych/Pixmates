// Radial menu page entry (ADR 015, plan M1-31). The window is created on open and destroyed on close by main, so the
// page lives for one menu: subscribe, draw, send the choice.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createTranslators } from '../shared/locale.ts';
import { menuWindowApi } from '../shared/window-api.ts';
import { MenuApp } from './MenuApp.tsx';

// Both locales; the page uses the one `menu:state` names (D-61).
const translators = createTranslators();
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <MenuApp api={menuWindowApi().menu} translators={translators} />
    </StrictMode>,
  );
