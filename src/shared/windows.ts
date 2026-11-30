// The renderer windows (SPEC §3.1; `menu` = the radial menu, ADR 015). IPC contracts list which roles may use a
// channel. Every role gets the same hardened window (`main/windows/secure.ts`), its own page and its own preload.
export const WINDOW_ROLES = ['stage', 'chat', 'settings', 'menu'] as const;
export type WindowRole = (typeof WINDOW_ROLES)[number];
