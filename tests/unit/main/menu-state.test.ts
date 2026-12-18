// `menu:state` as main builds it (plan M1-25, SPEC §3.2, UI-GUIDE §3): items with their enabled state / reason, the
// gallery of built-ins with idle thumbnails, the current character, the switch phase and the anchor.
import { describe, expect, it } from 'vitest';
import { menuState } from '../../../src/main/menu/state.ts';
import { IPC } from '../../../src/shared/ipc.ts';
import { stubPack } from '../../fixtures/stage-controller.ts';

const maid = stubPack('pixmates.maid');
const witch = stubPack('pixmates.witch', ['walk', 'idle_a']);
const anchor = { x: 245, y: 300 };
const base = {
  characters: [maid, witch],
  current: 'pixmates.maid',
  switching: { kind: 'none' } as const,
  canSwitch: true,
  anchor,
  locale: 'en' as const,
};

describe('menuState', () => {
  it('lists every item (quiet disabled until M3), the gallery with idle thumbnails, the anchor and the locale', () => {
    const state = menuState(base);
    expect(state).toEqual({
      items: [
        { id: 'switch', enabled: true },
        { id: 'quiet', enabled: false, reason: 'menu.quiet.soon' },
        { id: 'settings', enabled: true },
        { id: 'hide', enabled: true },
      ],
      characters: [
        {
          key: 'pixmates.maid',
          nameKey: 'character.maid.name',
          thumb: { url: 'app://characters/pixmates.maid/sprites/atlas.png', rect: { x: 0, y: 0, w: 48, h: 56 } },
        },
        {
          key: 'pixmates.witch',
          nameKey: 'character.witch.name',
          // witch's idle_a strip is the second one in its stub atlas.
          thumb: { url: 'app://characters/pixmates.witch/sprites/atlas.png', rect: { x: 48, y: 0, w: 48, h: 56 } },
        },
      ],
      current: 'pixmates.maid',
      switching: { kind: 'none' },
      anchor,
      locale: 'en',
    });
    expect(IPC['menu:state'].payload.safeParse(state).success).toBe(true);
  });

  it('disables every item without a reason while a switch loads; a failed one keeps the items on', () => {
    const loading = menuState({ ...base, switching: { kind: 'loading', key: 'pixmates.witch' } });
    expect(loading?.items.every((item) => !item.enabled && item.reason === null)).toBe(true);
    expect(loading?.switching).toEqual({ kind: 'loading', key: 'pixmates.witch' });
    const failed = menuState({ ...base, switching: { kind: 'failed', key: 'pixmates.witch' } });
    expect(failed?.items[0]).toEqual({ id: 'switch', enabled: true });
    expect(IPC['menu:state'].payload.safeParse(failed).success).toBe(true);
  });

  it('turns switching off with fewer than two characters or when switching is not offered (dev lineup)', () => {
    expect(menuState({ ...base, characters: [maid] })?.items[0]).toEqual({
      id: 'switch',
      enabled: false,
      reason: null,
    });
    expect(menuState({ ...base, canSwitch: false })?.items[0]).toEqual({ id: 'switch', enabled: false, reason: null });
  });

  it('leaves out packs without an i18n name or an idle frame; nothing when the current one cannot be shown', () => {
    const imported = stubPack('someone.cat');
    const noIdle = stubPack('pixmates.goth', ['walk']);
    const state = menuState({ ...base, characters: [maid, imported, noIdle, witch] });
    expect(state?.characters.map((cell) => cell.key)).toEqual(['pixmates.maid', 'pixmates.witch']);
    expect(menuState({ ...base, characters: [imported, maid], current: 'someone.cat' })).toBeUndefined();
    // A switch target the gallery cannot show is reported as no switch (the contract wants it in the gallery).
    const hidden = menuState({
      ...base,
      characters: [maid, imported],
      switching: { kind: 'loading', key: 'someone.cat' },
    });
    expect(hidden?.switching).toEqual({ kind: 'none' });
  });
});
