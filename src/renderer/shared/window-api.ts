// `window.pixmates` typed for the page's own window role. Main loads each role's page with that role's preload
// (`main/windows/`), so a page sees exactly its `WindowApis[role]`: no optional slices, no runtime guards. One accessor
// per page kind; each cast narrows the union of every role's API to the one that page's preload exposes.
import type { ChatWindowApi, MenuWindowApi, PingApi, StageWindowApi } from '../../shared/ipc.ts';

/** The stage page (`renderer/stage/`). */
export const stageWindowApi = (): StageWindowApi => window.pixmates as StageWindowApi;

/** The chat bubble page (`renderer/chat/`, ADR 017). */
export const chatWindowApi = (): ChatWindowApi => window.pixmates as ChatWindowApi;

/** The settings page (a ping-only placeholder until M2-23) and the chat placeholder's ping. */
export const pingWindowApi = (): PingApi => window.pixmates as PingApi;

/** The radial menu page (`renderer/menu/`, ADR 015): `menu.onState` / `menu.act` only. */
export const menuWindowApi = (): MenuWindowApi => window.pixmates as MenuWindowApi;
