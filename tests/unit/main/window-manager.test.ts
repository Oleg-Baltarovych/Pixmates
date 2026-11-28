// M1-17: `menu` is a window role (contracts, hardening) with no window behind it until M1-25 builds the radial menu.
// This pins the placeholder, so M1-25 replaces it on purpose (destroyAll then includes menu; roleOf resolves menu).
import { describe, expect, it, vi } from 'vitest';
import type { WindowRole } from '../../../src/shared/windows.ts';
import { WINDOW_ROLES } from '../../../src/shared/windows.ts';

const created: { role: WindowRole; destroyed: boolean }[] = [];
vi.mock('../../../src/main/windows/secure.ts', () => ({
  createSecureWindow: ({ role }: { role: WindowRole }) => {
    const record = { role, destroyed: false };
    created.push(record);
    return {
      webContents: { id: created.length },
      once: () => undefined,
      on: () => undefined,
      isDestroyed: () => record.destroyed,
      destroy: () => {
        record.destroyed = true;
      },
    };
  },
}));
const { WindowManager } = await import('../../../src/main/windows/manager.ts');

const paths = { mainDir: '', dev: false, devServerUrl: undefined };

describe('WindowManager menu placeholder (until M1-25)', () => {
  it('has no menu window, while every other role resolves once created', () => {
    const windows = new WindowManager(paths, () => ({}));
    windows.createStage();
    windows.showChat();
    windows.showSettings();
    expect(windows.windowOf('menu')).toBeUndefined();
    const live = WINDOW_ROLES.filter((role) => windows.windowOf(role) !== undefined);
    expect(live).toEqual(['stage', 'chat', 'settings']);
    // roleOf in main (index.ts) resolves through windowOf, so no web contents can claim the menu role yet.
    const ids = WINDOW_ROLES.map((role) => windows.windowOf(role)?.webContents.id);
    expect(ids[WINDOW_ROLES.indexOf('menu')]).toBeUndefined();
  });

  it('destroyAll destroys every window it created', () => {
    created.length = 0;
    const windows = new WindowManager(paths, () => ({}));
    windows.createStage();
    windows.showChat();
    windows.showSettings();
    windows.destroyAll();
    expect(created.map((c) => [c.role, c.destroyed])).toEqual([
      ['stage', true],
      ['chat', true],
      ['settings', true],
    ]);
  });
});
