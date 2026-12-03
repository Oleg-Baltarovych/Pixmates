// Chat bubble page entry (ADR 017 §1, plan M2-21). The window is created on the first open and hidden on close; main
// pushes `chat:state` on every load and open, and the page pulls it once on connect.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createTranslator, type Locale } from '../../i18n/translator.ts';
import { chatWindowApi } from '../shared/window-api.ts';
import { ChatApp } from './ChatApp.tsx';
import { createChat } from './store.ts';

// `uk` until the language setting lands (M5), like the menu and main's tray.
const locale: Locale = 'uk';
const t = createTranslator(locale);
const chat = createChat({
  api: chatWindowApi().chat,
  newId: () => crypto.randomUUID(),
  schedule: (flush) => {
    requestAnimationFrame(flush);
  },
});
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <ChatApp chat={chat} t={t} locale={locale} />
    </StrictMode>,
  );
