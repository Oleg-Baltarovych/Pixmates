// TrayService on a fake Electron tray (M1-23 review): the menu is built from the live state each time it opens, and a
// failed character icon keeps the previous one and is retried.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';
import type { CharacterPack } from '../../../src/main/characters/registry.ts';
import { createTranslator } from '../../../src/main/i18n.ts';
import type { TrayActions, TrayState } from '../../../src/main/services/tray-menu.ts';
import { stubPack } from '../../fixtures/stage-controller.ts';

/** A decoded image stand-in: `tag` names where it came from. */
interface FakeImage {
  readonly tag: string;
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  toBitmap(): Buffer;
  crop(rect: unknown): FakeImage;
  toPNG(): Buffer;
}

const h = vi.hoisted(() => {
  const trays: {
    image: unknown;
    images: unknown[];
    handlers: Map<string, () => void>;
    popped: unknown[];
    contextMenus: unknown[];
    tooltips: string[];
    destroyed: boolean;
  }[] = [];
  /** Packs whose atlas read fails (as a missing file would, with a path in the message). */
  const unreadable = new Set<string>();
  return { trays, unreadable };
});

vi.mock('electron', () => {
  const image = (tag: string): FakeImage => ({
    tag,
    isEmpty: () => tag === 'empty',
    getSize: () => ({ width: 48, height: 56 }),
    toBitmap: () => Buffer.alloc(0),
    crop: () => image(`${tag}:crop`),
    toPNG: () => Buffer.from(tag),
  });
  class Tray {
    readonly state = {
      image: undefined as unknown,
      images: [] as unknown[],
      handlers: new Map<string, () => void>(),
      popped: [] as unknown[],
      contextMenus: [] as unknown[],
      tooltips: [] as string[],
      destroyed: false,
    };
    constructor(img: unknown) {
      this.state.image = img;
      h.trays.push(this.state);
    }
    setToolTip(text: string): void {
      this.state.tooltips.push(text);
    }
    on(event: string, handler: () => void): this {
      this.state.handlers.set(event, handler);
      return this;
    }
    setImage(img: unknown): void {
      this.state.image = img;
      this.state.images.push(img);
    }
    setContextMenu(menu: unknown): void {
      this.state.contextMenus.push(menu);
    }
    popUpContextMenu(menu: unknown): void {
      this.state.popped.push(menu);
    }
    destroy(): void {
      this.state.destroyed = true;
    }
  }
  return {
    Tray,
    Menu: { buildFromTemplate: (template: MenuItemConstructorOptions[]) => ({ template }) },
    nativeImage: {
      createEmpty: () => image('empty'),
      createFromBuffer: (bytes: Buffer) => image(bytes.toString()),
    },
  };
});

vi.mock('../../../src/main/characters/registry.ts', () => ({
  readContainedSync: (_root: string, file: string) => {
    const id = file.split(/[\\/]/)[0] ?? '';
    if (h.unreadable.has(id)) {
      throw Object.assign(new Error(`ENOENT: no such file, open 'C:\\Users\\someone\\${file}'`), { code: 'ENOENT' });
    }
    return Buffer.from(id);
  },
}));

vi.mock('../../../src/main/services/tray-icon.ts', () => ({
  trayIconProblem: () => undefined,
  idleFrameRect: () => ({ x: 0, y: 0, width: 48, height: 56 }),
  trayIconCrop: () => ({ rect: { x: 0, y: 0, width: 16, height: 16 }, scaleFactor: 1 }),
}));

const { TrayService } = await import('../../../src/main/services/tray.ts');

const pack = (id: string): CharacterPack => {
  const { manifest } = stubPack(id);
  return { id, dir: id, manifest, atlas: 'sprites/atlas.png', atlasSize: { width: 48, height: 56 } };
};

const actions = (): TrayActions => ({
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

const baseState: TrayState = {
  stageVisible: true,
  layer: 'on-top',
  preset: 'm',
  hotkeys: { toggle: { kind: 'idle' }, next: { kind: 'idle' }, chat: { kind: 'idle' } },
  characters: [
    { id: 'pixmates.maid', name: { key: 'character.maid.name' } },
    { id: 'pixmates.goth', name: { key: 'character.goth.name' } },
  ],
  active: 'pixmates.maid',
  unsaved: false,
};

const t = createTranslator('uk');
const tray = () => {
  const state = h.trays.at(-1);
  if (!state) throw new Error('no tray');
  return state;
};
const tagOf = (image: unknown): string => (image as FakeImage).tag;
const labels = (menu: unknown): string[] =>
  (menu as { template: MenuItemConstructorOptions[] }).template.flatMap((i) =>
    i.label === undefined ? [] : [i.label],
  );

beforeEach(() => {
  h.trays.length = 0;
  h.unreadable.clear();
  vi.restoreAllMocks();
});

describe('TrayService menu', () => {
  it('builds the menu from the live state on every right-click, and never sets a snapshot menu', () => {
    let state = baseState;
    const a = actions();
    new TrayService(t, a, () => state, pack('pixmates.maid'), 'root');
    const open = tray().handlers.get('right-click');
    open?.();
    expect(labels(tray().popped[0])).toContain(t('tray.hide'));
    state = { ...state, stageVisible: false, unsaved: true };
    open?.();
    expect(labels(tray().popped[1])).toEqual(expect.arrayContaining([t('tray.show'), t('tray.unsaved')]));
    expect(tray().contextMenus).toEqual([]);
  });

  it('a left click still toggles the stage and opens no menu', () => {
    const toggleStage = vi.fn();
    new TrayService(t, { ...actions(), toggleStage }, () => baseState, pack('pixmates.maid'), 'root');
    tray().handlers.get('click')?.();
    expect(toggleStage).toHaveBeenCalledTimes(1);
    expect(tray().popped).toEqual([]);
  });
});

describe('TrayService icon', () => {
  it('follows the committed character; the same pack again keeps it', () => {
    const service = new TrayService(t, actions(), () => baseState, pack('pixmates.maid'), 'root');
    expect(tagOf(tray().image)).toBe('pixmates.maid:crop');
    service.setCharacter(pack('pixmates.maid'));
    expect(tray().images).toEqual([]);
    service.setCharacter(pack('pixmates.goth'));
    service.setCharacter(pack('pixmates.goth'));
    expect(tray().images.map(tagOf)).toEqual(['pixmates.goth:crop']);
  });

  it('a failed icon keeps the previous image and is tried again on the next commit of that pack', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = new TrayService(t, actions(), () => baseState, pack('pixmates.maid'), 'root');
    h.unreadable.add('pixmates.goth');
    service.setCharacter(pack('pixmates.goth'));
    expect(tagOf(tray().image)).toBe('pixmates.maid:crop');
    expect(tray().images).toEqual([]);
    h.unreadable.clear();
    service.setCharacter(pack('pixmates.goth'));
    expect(tagOf(tray().image)).toBe('pixmates.goth:crop');
    service.setCharacter(pack('pixmates.goth'));
    expect(tray().images).toHaveLength(1);
    // The log names the pack and a reason code, never the error message (it carries an absolute path).
    expect(warn).toHaveBeenCalledWith('[tray] pixmates.goth: no character icon (ENOENT)');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('Users');
  });

  it('only a first icon that cannot be built leaves the tray with the empty image', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    h.unreadable.add('pixmates.maid');
    const service = new TrayService(t, actions(), () => baseState, pack('pixmates.maid'), 'root');
    expect(tagOf(tray().image)).toBe('empty');
    h.unreadable.clear();
    service.setCharacter(pack('pixmates.maid')); // not counted as shown: retried
    expect(tagOf(tray().image)).toBe('pixmates.maid:crop');
  });

  it('logs a code for a pack that is not a built-in', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = new TrayService(t, actions(), () => baseState, pack('pixmates.maid'), 'root');
    service.setCharacter(pack('com.someone.cat'));
    expect(warn).toHaveBeenCalledWith('[tray] com.someone.cat: no character icon (not-builtin)');
    expect(tagOf(tray().image)).toBe('pixmates.maid:crop');
  });

  it('refreshText sets the tooltip again from the translator as it is now (a locale switch, D-61)', () => {
    let lang = 'uk';
    const live = (key: Parameters<typeof t>[0]): string => `${lang}:${key}`;
    const service = new TrayService(live, actions(), () => baseState, pack('pixmates.maid'), 'root');
    expect(tray().tooltips).toEqual(['uk:tray.tooltip']);
    lang = 'en';
    service.refreshText();
    expect(tray().tooltips).toEqual(['uk:tray.tooltip', 'en:tray.tooltip']);
  });

  it('dispose destroys the tray', () => {
    const service = new TrayService(t, actions(), () => baseState, pack('pixmates.maid'), 'root');
    service.dispose();
    expect(tray().destroyed).toBe(true);
  });
});
