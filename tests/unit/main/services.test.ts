import { describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import { HotkeyService, onePerHold, type ShortcutApi } from '../../../src/main/services/hotkeys.ts';
import { HOTKEY_REPEAT_QUIET_MS } from '../../../src/content/behavior.ts';
import { trayCharacter, trayTemplate, type TrayState } from '../../../src/main/services/tray-menu.ts';
import type { CharacterPack } from '../../../src/main/characters/registry.ts';
import { StageController } from '../../../src/main/stage/controller.ts';
import type { Manifest } from '../../../src/shared/pack.ts';
import { createTranslator } from '../../../src/main/i18n.ts';
import en from '../../../src/i18n/locales/en.json';
import uk from '../../../src/i18n/locales/uk.json';

function fakeShortcuts(taken: readonly string[] = []) {
  const registered = new Map<string, () => void>();
  const api: ShortcutApi = {
    register: (accelerator, callback) => {
      if (taken.includes(accelerator) || registered.has(accelerator)) return false;
      registered.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator) => {
      registered.delete(accelerator);
    },
    unregisterAll: () => {
      registered.clear();
    },
  };
  return { api, registered };
}

describe('HotkeyService', () => {
  it('registers the toggle and fires it', () => {
    const fake = fakeShortcuts();
    const service = new HotkeyService(fake.api);
    const onPress = vi.fn();
    expect(service.bind('toggle', 'Control+Alt+P', onPress)).toEqual({
      kind: 'registered',
      accelerator: 'Control+Alt+P',
    });
    fake.registered.get('Control+Alt+P')?.();
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('reports a conflict instead of throwing when another app owns the combination', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = new HotkeyService(fakeShortcuts(['Control+Alt+P']).api);
    expect(service.bind('toggle', 'Control+Alt+P', vi.fn())).toEqual({
      kind: 'conflict',
      accelerator: 'Control+Alt+P',
    });
    expect(service.statuses().toggle.kind).toBe('conflict');
  });

  it('keeps toggle and next apart: a conflict on one leaves the other registered (M1-23)', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fake = fakeShortcuts(['Control+Alt+N']);
    const service = new HotkeyService(fake.api);
    const toggle = vi.fn();
    service.bind('toggle', 'Control+Alt+P', toggle);
    service.bind('next', 'Control+Alt+N', vi.fn());
    expect(service.statuses()).toEqual({
      toggle: { kind: 'registered', accelerator: 'Control+Alt+P' },
      next: { kind: 'conflict', accelerator: 'Control+Alt+N' },
      chat: { kind: 'idle' },
    });
    fake.registered.get('Control+Alt+P')?.();
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('can bind again (releases the previous binding of that name only) and unregisters everything on dispose', () => {
    const fake = fakeShortcuts();
    const service = new HotkeyService(fake.api);
    service.bind('toggle', 'Control+Alt+P', vi.fn());
    service.bind('next', 'Control+Alt+N', vi.fn());
    expect(service.bind('toggle', 'Control+Alt+P', vi.fn()).kind).toBe('registered');
    expect(service.bind('toggle', 'Control+Alt+O', vi.fn()).kind).toBe('registered');
    expect([...fake.registered.keys()].sort()).toEqual(['Control+Alt+N', 'Control+Alt+O']);
    service.dispose();
    expect(fake.registered.size).toBe(0);
    expect(service.statuses()).toEqual({
      toggle: { kind: 'idle' },
      next: { kind: 'idle' },
      chat: { kind: 'idle' },
    });
  });
});
describe('onePerHold (Windows autorepeats a held global shortcut, M1-23 security review)', () => {
  it('a held key fires once: repeats inside the quiet gap are dropped, and each one extends it', () => {
    let now = 1_000;
    const press = vi.fn();
    const pressed = onePerHold(() => now, HOTKEY_REPEAT_QUIET_MS, press);
    pressed();
    // Autorepeat: the first repeat after the keyboard delay, then a fast train, for longer than the gap itself.
    for (let held = 0; held < 3 * HOTKEY_REPEAT_QUIET_MS; held += 33) {
      now += 33;
      pressed();
    }
    expect(press).toHaveBeenCalledTimes(1);
    now += HOTKEY_REPEAT_QUIET_MS; // released, pressed again later
    pressed();
    expect(press).toHaveBeenCalledTimes(2);
  });

  it('the gap outlasts the longest Windows keyboard repeat delay (~1 s)', () => {
    expect(HOTKEY_REPEAT_QUIET_MS).toBeGreaterThan(1_000);
  });

  it('a clock step back never locks the hotkey', () => {
    let now = 10_000;
    const press = vi.fn();
    const pressed = onePerHold(() => now, HOTKEY_REPEAT_QUIET_MS, press);
    pressed();
    now = 0;
    pressed();
    expect(press).toHaveBeenCalledTimes(2);
  });
});

describe('locales', () => {
  it('uk and en have the same keys', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(uk).sort());
  });

  // Language switch LS-06 (D-61): en is a full interface now, not a fallback.
  it('every value is a non-empty string in both locales', () => {
    for (const [name, table] of [
      ['uk', uk],
      ['en', en],
    ] as const) {
      const empty = Object.entries(table).filter(([, value]) => typeof value !== 'string' || value.trim() === '');
      expect(empty, name).toEqual([]);
    }
  });

  it('each key has the same {{placeholders}} in uk and en', () => {
    const placeholders = (text: string): string[] =>
      [...text.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/gu)].map((m) => m[1] ?? '').sort();
    const enTable: Record<string, string> = en;
    const mismatched = Object.entries(uk as Record<string, string>).filter(
      ([key, value]) => placeholders(value).join() !== placeholders(enTable[key] ?? '').join(),
    );
    expect(mismatched.map(([key]) => key)).toEqual([]);
  });

  it('translates flat keys with interpolation', () => {
    const t = createTranslator('uk');
    expect(t('tray.size')).toBe('Розмір');
    expect(t('tray.size.m')).toBe('Середній');
    expect(t('hotkey.conflict', { accelerator: 'Ctrl+Alt+P' })).toContain('Ctrl+Alt+P');
    expect(createTranslator('en')('tray.quit')).toBe('Quit');
  });
});

describe('trayTemplate', () => {
  const t = createTranslator('uk');
  const actions = () => ({
    toggleStage: vi.fn(),
    switchTo: vi.fn(),
    nextCharacter: vi.fn(),
    showChat: vi.fn(),
    explainClipboard: vi.fn(),
    showSettings: vi.fn(),
    setLayer: vi.fn(),
    setPreset: vi.fn(),
    nudge: vi.fn(),
    quit: vi.fn(),
  });
  const state: TrayState = {
    stageVisible: true,
    layer: 'on-top',
    preset: 'm',
    hotkeys: {
      toggle: { kind: 'registered', accelerator: 'Control+Alt+P' },
      next: { kind: 'registered', accelerator: 'Control+Alt+N' },
      chat: { kind: 'registered', accelerator: 'Control+Shift+Space' },
    },
    characters: [
      { id: 'pixmates.maid', name: { key: 'character.maid.name' } },
      { id: 'pixmates.goth', name: { key: 'character.goth.name' } },
      { id: 'pixmates.vampire', name: { key: 'character.vampire.name' } },
    ],
    active: 'pixmates.goth',
    unsaved: false,
  };
  const find = (items: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions | undefined => {
    for (const item of items) {
      if (item.label === label) return item;
      if (Array.isArray(item.submenu)) {
        const inner = find(item.submenu, label);
        if (inner) return inner;
      }
    }
    return undefined;
  };
  const click = (item: MenuItemConstructorOptions | undefined): void => {
    // The template's click handlers ignore their Electron arguments.
    (item?.click as (() => void) | undefined)?.();
  };
  const submenuOf = (items: MenuItemConstructorOptions[], label: string): MenuItemConstructorOptions[] => {
    const submenu = find(items, label)?.submenu;
    return Array.isArray(submenu) ? submenu : [];
  };

  it('shows hide/show by stage visibility and checks the current layer and size', () => {
    const items = trayTemplate(state, t, actions());
    expect(find(items, 'Сховати персонажа')).toBeDefined();
    expect(find(trayTemplate({ ...state, stageVisible: false }, t, actions()), 'Показати персонажа')).toBeDefined();
    expect(find(items, 'Поверх усіх вікон')?.checked).toBe(true);
    expect(find(items, 'Лише на робочому столі')?.checked).toBe(false);
    expect(find(items, 'Середній')?.checked).toBe(true);
  });

  // M2-18 (D-38, D-39): «Чат» opens the bubble (with its hotkey hint), «Поясни скопійоване» is its own action — the
  // only tray path that reads the clipboard.
  it('wires the chat and «explain the copied text» items apart', () => {
    const a = actions();
    const items = trayTemplate(state, t, a);
    const chat = find(items, t('tray.chat'));
    expect(chat?.accelerator).toBe('Control+Shift+Space');
    click(chat);
    expect(a.showChat).toHaveBeenCalledOnce();
    expect(a.explainClipboard).not.toHaveBeenCalled();
    click(find(items, t('tray.explain')));
    expect(a.explainClipboard).toHaveBeenCalledOnce();
    expect(a.showChat).toHaveBeenCalledOnce();
  });

  it('wires layer, size, fine steps and quit to the actions', () => {
    const a = actions();
    const items = trayTemplate(state, t, a);
    click(find(items, 'Лише на робочому столі'));
    click(find(items, 'Великий'));
    click(find(items, 'Більше'));
    click(find(items, 'Менше'));
    click(find(items, 'Вийти'));
    expect(a.setLayer).toHaveBeenCalledWith('desktop');
    expect(a.setPreset).toHaveBeenCalledWith('l');
    expect(a.nudge).toHaveBeenNthCalledWith(1, 1);
    expect(a.nudge).toHaveBeenNthCalledWith(2, -1);
    expect(a.quit).toHaveBeenCalledTimes(1);
  });

  it('lists the characters by their i18n names in order, the active one checked (SPEC §8, D-30, D-31)', () => {
    const characters = submenuOf(trayTemplate(state, t, actions()), 'Персонаж').filter((i) => i.type === 'radio');
    expect(characters.map((i) => [i.label, i.checked])).toEqual([
      ['Нікс', false],
      ['Марта', true],
      ['Граф Веспер', false],
    ]);
    const english = submenuOf(trayTemplate(state, createTranslator('en'), actions()), 'Character');
    expect(english.filter((i) => i.type === 'radio').map((i) => i.label)).toEqual(['Nyx', 'Marta', 'Count Vesper']);
  });

  it('a character item requests the switch; the active one does nothing; "next" asks for the next one', () => {
    const a = actions();
    const items = trayTemplate(state, t, a);
    click(find(items, 'Граф Веспер'));
    click(find(items, 'Марта'));
    click(find(items, 'Наступний персонаж'));
    expect(a.switchTo).toHaveBeenCalledTimes(1);
    expect(a.switchTo).toHaveBeenCalledWith('pixmates.vampire');
    expect(a.nextCharacter).toHaveBeenCalledTimes(1);
  });

  it('shows a pack without an i18n name by its own name, and no choice with fewer than two characters', () => {
    const imported = trayTemplate(
      {
        ...state,
        characters: [...state.characters, { id: 'com.someone.cat', name: { text: 'Cat' } }],
      },
      t,
      actions(),
    );
    expect(find(imported, 'Cat')?.type).toBe('radio');
    // A manifest name is plain text: `&` would mark a mnemonic in a Windows menu label (M1-23 security review).
    const ampersand = trayTemplate(
      { ...state, characters: [...state.characters, { id: 'com.someone.cat', name: { text: 'Cat & Dog' } }] },
      t,
      actions(),
    );
    expect(find(ampersand, 'Cat && Dog')?.type).toBe('radio');
    const solo = trayTemplate(
      {
        ...state,
        characters: [{ id: 'pixmates.maid', name: { key: 'character.maid.name' } }],
        active: 'pixmates.maid',
      },
      t,
      actions(),
    );
    expect(find(solo, 'Персонаж')?.enabled).toBe(false);
    expect(find(solo, 'Наступний персонаж')).toBeUndefined();
  });

  it('shows the hotkeys next to show/hide and next only while they are registered', () => {
    const items = trayTemplate(state, t, actions());
    expect(find(items, 'Сховати персонажа')).toMatchObject({
      accelerator: 'Control+Alt+P',
      registerAccelerator: false,
    });
    expect(find(items, 'Наступний персонаж')).toMatchObject({
      accelerator: 'Control+Alt+N',
      registerAccelerator: false,
    });
    const idle = trayTemplate(
      {
        ...state,
        hotkeys: { toggle: { kind: 'idle' }, next: { kind: 'idle' }, chat: { kind: 'idle' } },
      },
      t,
      actions(),
    );
    expect(find(idle, 'Сховати персонажа')?.accelerator).toBeUndefined();
    expect(find(idle, 'Наступний персонаж')?.accelerator).toBeUndefined();
  });

  it('shows quiet mode disabled with its reason until M3 (SPEC §8, D-27)', () => {
    const quiet = find(trayTemplate(state, t, actions()), t('tray.quiet.soon'));
    expect(quiet?.enabled).toBe(false);
    expect(t('tray.quiet.soon')).toContain('Тихий режим');
  });

  it('shows a disabled conflict notice per taken hotkey only', () => {
    const toggle = t('hotkey.conflict', { accelerator: 'Control+Alt+P' });
    const next = t('hotkey.conflict', { accelerator: 'Control+Alt+N' });
    const clean = trayTemplate(state, t, actions());
    expect(find(clean, toggle)).toBeUndefined();
    expect(find(clean, next)).toBeUndefined();
    const conflict = trayTemplate(
      {
        ...state,
        hotkeys: {
          ...state.hotkeys,
          next: { kind: 'conflict', accelerator: 'Control+Alt+N' },
        },
      },
      t,
      actions(),
    );
    expect(find(conflict, next)?.enabled).toBe(false);
    expect(find(conflict, toggle)).toBeUndefined();
    expect(find(conflict, 'Наступний персонаж')?.accelerator).toBeUndefined();
  });

  it('shows "changes not saved" only while a store does not persist', () => {
    const label = t('tray.unsaved');
    expect(find(trayTemplate(state, t, actions()), label)).toBeUndefined();
    expect(find(trayTemplate({ ...state, unsaved: true }, t, actions()), label)?.enabled).toBe(false);
  });
});
describe('StageController', () => {
  it('does not read display metrics before attach (screen is unavailable before app ready)', () => {
    const display = vi.fn(() => ({ workArea: { x: 0, y: 0, width: 1536, height: 816 }, scaleFactor: 1.25 }));
    const controller = new StageController({
      stage: () => undefined,
      display,
      cursor: () => ({ x: 0, y: 0 }),
      now: () => 0,
      seed: 1,
    });
    expect(display).not.toHaveBeenCalled();
    expect(controller.preset).toBe('m');
    expect(controller.layer).toBe('on-top');
  });

  it('steps the scale within the clamp and returns to the preset scale on a preset change', () => {
    const display = () => ({ workArea: { x: 0, y: 0, width: 1536, height: 816 }, scaleFactor: 1.25 });
    // A built-in-shaped pack (48 × 56, scaleRef 48); the controller reads only the sizing fields.
    const manifest = { frameSize: { w: 48, h: 56 }, scaleRef: 48, animations: {} } as unknown as Manifest; // test stub
    const pack: CharacterPack = {
      id: 'pixmates.maid',
      dir: '',
      manifest,
      atlas: 'sprites/atlas.png',
      atlasSize: { width: 48, height: 56 },
    };
    const controller = new StageController({
      stage: () => undefined,
      display,
      cursor: () => ({ x: 0, y: 0 }),
      now: () => 0,
      seed: 1,
      characters: () => [{ key: pack.id, pack }],
    });
    controller.setPreset('m');
    expect(controller.scale).toBe(4);
    controller.nudge(1);
    controller.nudge(1);
    controller.nudge(1);
    expect(controller.scale).toBe(5); // clamp: 25 % of 816 DIP at 125 % over scaleRef 48
    controller.setPreset('s');
    expect(controller.scale).toBe(3);
  });
});

describe('trayCharacter', () => {
  const pack = (id: string, name: string) => ({ id, manifest: { name } });

  it('names a built-in by its D-30 i18n key, anything else by its manifest name', () => {
    expect(trayCharacter(pack('pixmates.witch', 'witch'))).toEqual({
      id: 'pixmates.witch',
      name: { key: 'character.witch.name' },
    });
    expect(trayCharacter(pack('com.someone.cat', 'Cat'))).toEqual({ id: 'com.someone.cat', name: { text: 'Cat' } });
    // A built-in prefix with no locale entry (a roster id the locales do not know) falls back to the manifest name.
    expect(trayCharacter(pack('pixmates.golem', 'Golem')).name).toEqual({ text: 'Golem' });
  });
});
