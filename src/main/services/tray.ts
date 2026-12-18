// System tray (plan M0-07, M1-23). The context menu is built from the live `TrayState` each time it opens
// (`right-click`, which Windows also sends for a keyboard-opened menu); the icon follows the character on stage.
import { join } from 'node:path';
import { Menu, nativeImage, Tray, type NativeImage } from 'electron';
import { idleFrameRect } from '../../shared/head-crop.ts';
import { isBuiltinPackId } from '../../shared/pack.ts';
import { readContainedSync, type CharacterPack } from '../characters/registry.ts';
import type { MessageKey } from '../i18n.ts';
import { CHARACTER_FILE_MAX_BYTES } from '../windows/app-protocol.ts';
import { trayIconCrop, trayIconProblem } from './tray-icon.ts';
import { trayTemplate, type TrayActions, type TrayState } from './tray-menu.ts';

/** Why a character icon could not be built: a short code for the log (never a message: those carry paths). */
class IconFailure extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** The log reason of any failure: our code, else a Node errno code (`ENOENT`), else the error's name. */
function reasonOf(error: unknown): string {
  if (error instanceof IconFailure) return error.reason;
  if (!(error instanceof Error)) return 'unknown';
  const code: unknown = 'code' in error ? error.code : undefined;
  return typeof code === 'string' ? code : error.name;
}

/**
 * Tray icon from the active character's idle frame (tray-icon.ts), shown at 16 DIP. Pack bytes are decoded in main,
 * so: built-ins only, contained + size-capped read (no links), decoded size = the header the registry validated.
 * Any failure → undefined and a log line (pack id + reason code); the caller keeps the icon it has.
 */
function trayIcon(charactersRoot: string, pack: CharacterPack | undefined): NativeImage | undefined {
  if (!pack) return undefined; // main has already logged the error
  try {
    if (!isBuiltinPackId(pack.id)) throw new IconFailure('not-builtin');
    const bytes = readContainedSync(charactersRoot, join(pack.dir, pack.atlas), CHARACTER_FILE_MAX_BYTES);
    const atlas = nativeImage.createFromBuffer(bytes);
    if (trayIconProblem(pack, atlas.getSize()) !== undefined) throw new IconFailure('atlas-size');
    const frame = idleFrameRect(pack.manifest);
    const { width, height } = atlas.getSize();
    const crop = frame && trayIconCrop(frame, { width, height, data: atlas.toBitmap() });
    if (!crop) throw new IconFailure('no-opaque-idle-frame');
    const icon = atlas.crop(crop.rect);
    if (icon.isEmpty()) throw new IconFailure('empty-crop');
    return nativeImage.createFromBuffer(icon.toPNG(), { scaleFactor: crop.scaleFactor });
  } catch (error) {
    console.warn(`[tray] ${pack.id}: no character icon (${reasonOf(error)})`);
    return undefined;
  }
}

export class TrayService {
  readonly #tray: Tray;
  readonly #charactersRoot: string;
  readonly #t: (key: MessageKey, values?: Record<string, string>) => string;
  /** The pack the icon shows; a re-commit of the same pack keeps the icon, a failed build leaves it unset (retried). */
  #iconOf: string | undefined;

  constructor(
    t: (key: MessageKey, values?: Record<string, string>) => string,
    actions: TrayActions,
    /** Read each time the menu opens, so it never shows a stale snapshot. */
    getState: () => TrayState,
    character: CharacterPack | undefined,
    charactersRoot: string,
  ) {
    this.#charactersRoot = charactersRoot;
    this.#t = t;
    const icon = trayIcon(charactersRoot, character);
    this.#iconOf = icon && character?.id;
    // The empty image only when the first icon cannot be built: a tray needs some image to exist.
    this.#tray = new Tray(icon ?? nativeImage.createEmpty());
    this.#tray.setToolTip(t('tray.tooltip'));
    this.#tray.on('click', () => {
      actions.toggleStage();
    });
    // No `setContextMenu`: with a menu set, Windows pops that one and never emits `right-click`.
    this.#tray.on('right-click', () => {
      this.#tray.popUpContextMenu(Menu.buildFromTemplate(trayTemplate(getState(), t, actions)));
    });
  }

  /** A switch committed (`StageController` `onCommit`): the icon becomes the new character's head. */
  setCharacter(character: CharacterPack): void {
    if (character.id === this.#iconOf) return;
    const icon = trayIcon(this.#charactersRoot, character);
    if (!icon) return; // keeps the previous image; the next commit of this pack tries again
    this.#iconOf = character.id;
    this.#tray.setImage(icon);
  }

  /** The locale changed (D-61): text set once (the tooltip) is set again; the menu is built at each open anyway. */
  refreshText(): void {
    this.#tray.setToolTip(this.#t('tray.tooltip'));
  }

  dispose(): void {
    this.#tray.destroy();
  }
}
