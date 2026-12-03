// Chat bubble placeholder (ADR 017): the window, its placement and the channels are main's (M2-18); the bubble UI is
// M2-21. Until then the page only answers the ping and owns Esc as the bubble will (Esc → `chat:close`).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Placeholder } from '../shared/Placeholder.tsx';
import { chatWindowApi } from '../shared/window-api.ts';

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') chatWindowApi().chat.close();
});

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <Placeholder title="Chat" />
    </StrictMode>,
  );
