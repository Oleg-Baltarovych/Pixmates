// Chat bubble page entry (ADR 017 §1, plan M2-21). The window is created on the first open and hidden on close; main
// pushes `chat:state` on every load and open, and the page pulls it once on connect.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createTranslators } from '../shared/locale.ts';
import { chatWindowApi } from '../shared/window-api.ts';
import { ChatApp } from './ChatApp.tsx';
import { createChat } from './store.ts';

// Both locales; the page uses the one `chat:state` names (D-61).
const translators = createTranslators();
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
      <ChatApp chat={chat} translators={translators} />
    </StrictMode>,
  );
