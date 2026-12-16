// `menu:state` as main builds it (plan M1-25, SPEC §3.2, UI-GUIDE §3): a pure function of what main knows, so the
// contract is tested without Electron. Only allow-listed i18n keys and atlas rects cross into the menu, no free text.
import type { CharacterId } from '../../core/types.ts';
import { ATLAS_URL, type PayloadOf } from '../../shared/ipc.ts';
import { BUILTIN_PREFIX, isBuiltinPackId } from '../../shared/pack.ts';
import type { CharacterPack } from '../characters/registry.ts';
import { isCharacterNameKey } from '../../i18n/keys.ts';
import { idleFrameRect } from '../../shared/head-crop.ts';

export type MenuState = PayloadOf<'menu:state'>;
export type MenuSwitching = MenuState['switching'];
type MenuCell = MenuState['characters'][number];

export interface MenuStateInput {
  /** The gallery candidates in switch order (`switchOrder`), the current character included. */
  readonly characters: readonly CharacterPack[];
  readonly current: CharacterId;
  readonly switching: MenuSwitching;
  /** Whether the menu may offer a switch at all (false in the dev art lineup, like the tray). */
  readonly canSwitch: boolean;
  readonly anchor: MenuState['anchor'];
  /** The interface language now (D-61). */
  readonly locale: MenuState['locale'];
}

/**
 * A gallery cell for a built-in with a locale name and an idle frame; undefined otherwise. Imported packs (M5) have
 * only a manifest name, which is free text: they join the gallery when the contract gets a checked name field.
 */
function cellOf(pack: CharacterPack): MenuCell | undefined {
  if (!isBuiltinPackId(pack.id)) return undefined;
  const nameKey = `character.${pack.id.slice(BUILTIN_PREFIX.length)}.name`;
  const rect = idleFrameRect(pack.manifest);
  const url = `app://characters/${pack.id}/${pack.atlas}`;
  if (!isCharacterNameKey(nameKey) || !rect || !ATLAS_URL.test(url)) return undefined;
  return { key: pack.id, nameKey, thumb: { url, rect: { x: rect.x, y: rect.y, w: rect.width, h: rect.height } } };
}

/** The menu's state; undefined when the current character cannot be shown in the gallery (nothing to anchor it). */
export function menuState(input: MenuStateInput): MenuState | undefined {
  const characters = input.characters.flatMap((pack) => cellOf(pack) ?? []);
  const keys = new Set(characters.map((cell) => cell.key));
  if (!keys.has(input.current)) return undefined;
  const loading = input.switching.kind === 'loading';
  // The contract wants a switch target in the gallery; one it cannot show is reported as none.
  const switching =
    input.switching.kind === 'none' || keys.has(input.switching.key) ? input.switching : { kind: 'none' as const };
  const on = (id: MenuState['items'][number]['id'], enabled: boolean): MenuState['items'][number] =>
    enabled && !loading ? { id, enabled: true } : { id, enabled: false, reason: null };
  return {
    items: [
      on('switch', input.canSwitch && characters.length >= 2),
      // Quiet mode lands in M3 (SPEC §8, D-27): shown, disabled, with its reason (none while a switch runs).
      loading ? on('quiet', false) : { id: 'quiet', enabled: false, reason: 'menu.quiet.soon' },
      on('settings', true),
      on('hide', true),
    ],
    characters,
    current: input.current,
    switching,
    anchor: input.anchor,
    locale: input.locale,
  };
}
