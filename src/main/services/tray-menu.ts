// Tray menu template (plan M0-07, M1-23; SPEC §8): a pure function of the app state, so it is unit-tested without
// Electron.
import type { MenuItemConstructorOptions } from 'electron';
import type { SizePreset } from '../../content/stage.ts';
import type { CharacterId } from '../../core/types.ts';
import { BUILTIN_PREFIX, isBuiltinPackId } from '../../shared/pack.ts';
import { isMessageKey, type MessageKey } from '../i18n.ts';
import type { HotkeyName, HotkeyStatuses } from './hotkeys.ts';
import type { LayerMode } from '../stage/controller.ts';

/** A switchable character: built-ins by their D-30 i18n name, any other pack by its (validated) manifest name. */
export interface TrayCharacter {
  readonly id: CharacterId;
  readonly name: { readonly key: MessageKey } | { readonly text: string };
}

export interface TrayState {
  readonly stageVisible: boolean;
  readonly layer: LayerMode;
  readonly preset: SizePreset;
  readonly hotkeys: HotkeyStatuses;
  /** In switch order (`switchOrder`). */
  readonly characters: readonly TrayCharacter[];
  /** The character on stage (the committed one after a switch). */
  readonly active: CharacterId | undefined;
  /** A store's changes do not reach the disk (`unsavedStores` not empty). */
  readonly unsaved: boolean;
}

export interface TrayActions {
  toggleStage(): void;
  switchTo(id: CharacterId): void;
  nextCharacter(): void;
  /** Opens the chat bubble (`chat/controller.ts`). */
  showChat(): void;
  /** Opens the chat and explains the copied text: the only tray path that reads the clipboard (D-39). */
  explainClipboard(): void;
  showSettings(): void;
  setLayer(layer: LayerMode): void;
  setPreset(preset: SizePreset): void;
  nudge(delta: 1 | -1): void;
  quit(): void;
}

type Translate = (key: MessageKey, values?: Record<string, string>) => string;

/** The tray entry of a pack: `character.<rosterId>.name` for a built-in the locales name, else the manifest name. */
export function trayCharacter(pack: {
  readonly id: CharacterId;
  readonly manifest: { readonly name: string };
}): TrayCharacter {
  const key = isBuiltinPackId(pack.id) ? `character.${pack.id.slice(BUILTIN_PREFIX.length)}.name` : undefined;
  return { id: pack.id, name: key !== undefined && isMessageKey(key) ? { key } : { text: pack.manifest.name } };
}

export function trayTemplate(state: TrayState, t: Translate, actions: TrayActions): MenuItemConstructorOptions[] {
  /** The accelerator as a hint on the item; the global shortcut itself is registered by HotkeyService. */
  const hint = (name: HotkeyName): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'> => {
    const status = state.hotkeys[name];
    return status.kind === 'registered' ? { accelerator: status.accelerator, registerAccelerator: false } : {};
  };
  const layer = (mode: LayerMode, key: MessageKey): MenuItemConstructorOptions => ({
    label: t(key),
    type: 'radio',
    checked: state.layer === mode,
    click: () => {
      actions.setLayer(mode);
    },
  });
  const size = (preset: SizePreset, key: MessageKey): MenuItemConstructorOptions => ({
    label: t(key),
    type: 'radio',
    checked: state.preset === preset,
    click: () => {
      actions.setPreset(preset);
    },
  });
  const character = ({ id, name }: TrayCharacter): MenuItemConstructorOptions => ({
    // A manifest name is plain text: a lone `&` would mark a mnemonic in a Windows menu label (security review).
    label: 'key' in name ? t(name.key) : name.text.replaceAll('&', '&&'),
    type: 'radio',
    checked: state.active === id,
    click: () => {
      if (id !== state.active) actions.switchTo(id);
    },
  });
  const characters: MenuItemConstructorOptions =
    state.characters.length < 2
      ? { label: t('tray.character'), enabled: false }
      : {
          label: t('tray.character'),
          submenu: [
            ...state.characters.map(character),
            { type: 'separator' },
            {
              label: t('tray.character.next'),
              ...hint('next'),
              click: () => {
                actions.nextCharacter();
              },
            },
          ],
        };
  const conflicts: MenuItemConstructorOptions[] = Object.values(state.hotkeys).flatMap((status) =>
    status.kind === 'conflict'
      ? [{ label: t('hotkey.conflict', { accelerator: status.accelerator }), enabled: false }]
      : [],
  );
  const unsaved: MenuItemConstructorOptions[] = state.unsaved ? [{ label: t('tray.unsaved'), enabled: false }] : [];
  return [
    {
      label: t(state.stageVisible ? 'tray.hide' : 'tray.show'),
      ...hint('toggle'),
      click: () => {
        actions.toggleStage();
      },
    },
    characters,
    {
      label: t('tray.chat'),
      ...hint('chat'),
      click: () => {
        actions.showChat();
      },
    },
    {
      label: t('tray.explain'),
      click: () => {
        actions.explainClipboard();
      },
    },
    {
      label: t('tray.settings'),
      click: () => {
        actions.showSettings();
      },
    },
    { type: 'separator' },
    { label: t('tray.layer'), submenu: [layer('on-top', 'tray.layer.onTop'), layer('desktop', 'tray.layer.desktop')] },
    {
      label: t('tray.size'),
      submenu: [
        size('s', 'tray.size.s'),
        size('m', 'tray.size.m'),
        size('l', 'tray.size.l'),
        { type: 'separator' },
        {
          label: t('tray.size.bigger'),
          click: () => {
            actions.nudge(1);
          },
        },
        {
          label: t('tray.size.smaller'),
          click: () => {
            actions.nudge(-1);
          },
        },
      ],
    },
    // Visible but disabled with its reason until M3 (SPEC §8, D-27).
    { label: t('tray.quiet.soon'), enabled: false },
    ...conflicts,
    ...unsaved,
    { type: 'separator' },
    {
      label: t('tray.quit'),
      click: () => {
        actions.quit();
      },
    },
  ];
}
