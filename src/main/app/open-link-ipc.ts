// `app:open-link` in main (M2-17 review): one channel for the chat bubble and the settings window, so both share one
// rate budget (`CHAT_ACTION_RATE`). The router has already checked the sender (chat or settings page) and parsed an
// `https:` URL ≤ `LIMITS.linkMax`. Until M2-18's `app/external.ts` (re-parse with `URL`, refuse a username / password,
// exact hostname allow-list, never the raw string to `shell.openExternal`), main passes an opener that opens nothing.
import { CHAT_ACTION_RATE } from '../../content/ai.ts';
import { CHANNEL } from '../../shared/ipc.ts';
import { rateOf, type IpcRouter } from '../ipc/handle.ts';

export function registerOpenLinkIpc(ipc: IpcRouter, open: (url: string) => void, clock: () => number): void {
  ipc.on(
    CHANNEL.openLink,
    ({ url }) => {
      open(url);
    },
    { rate: rateOf(CHAT_ACTION_RATE, clock) },
  );
}
