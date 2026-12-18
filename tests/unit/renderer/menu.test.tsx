// @vitest-environment jsdom
// Radial menu page (ADR 015, UI-GUIDE §3, plan M1-31): roles, keys, focus and the actions it sends. The page decides
// nothing: it draws `menu:state` and sends `menu:action` through the preload API.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CharacterNameKey } from '../../../src/i18n/keys.ts';
import { createTranslator, isMessageKey } from '../../../src/i18n/translator.ts';
import { MenuApp } from '../../../src/renderer/menu/MenuApp.tsx';
import { MENU_REASONS, type MenuAction, type MenuApi, type PayloadOf } from '../../../src/shared/ipc.ts';
import { radialLayout } from '../../../src/shared/radial-layout.ts';
import { createTranslators } from '../../../src/renderer/shared/locale.ts';

type MenuState = PayloadOf<'menu:state'>;

const t = createTranslator('uk');
const translators = createTranslators();

type BuiltinId = CharacterNameKey extends `character.${infer Id}.name` ? Id : never;

const cell = (id: BuiltinId, x: number): MenuState['characters'][number] => ({
  key: `pixmates.${id}`,
  nameKey: `character.${id}.name`,
  thumb: { url: `app://characters/pixmates.${id}/sprites/atlas.png`, rect: { x, y: 0, w: 48, h: 56 } },
});

function makeState(over: Partial<MenuState> = {}): MenuState {
  return {
    items: [
      { id: 'switch', enabled: true },
      { id: 'quiet', enabled: false, reason: 'menu.quiet.soon' },
      { id: 'settings', enabled: true },
      { id: 'hide', enabled: true },
    ],
    characters: [cell('maid', 0), cell('witch', 48), cell('ronin', 96)],
    current: 'pixmates.maid',
    switching: { kind: 'none' },
    anchor: { x: 245, y: 445 },
    locale: 'uk',
    ...over,
  };
}

const LOADING: Partial<MenuState> = {
  items: (['switch', 'quiet', 'settings', 'hide'] as const).map((id) => ({ id, enabled: false, reason: null })),
  switching: { kind: 'loading', key: 'pixmates.witch' },
};

/** A preload stand-in: records actions and live subscriptions. */
function fakeApi() {
  const listeners = new Set<(state: MenuState) => void>();
  const actions: MenuAction[] = [];
  const api: MenuApi = {
    onState: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    act: (action) => {
      actions.push(action);
    },
  };
  const push = (state: MenuState): void => {
    act(() => {
      for (const listener of listeners) listener(state);
    });
  };
  return { api, actions, listeners, push };
}

function setup(state: MenuState = makeState()) {
  const fake = fakeApi();
  const view = render(<MenuApp api={fake.api} translators={translators} />);
  fake.push(state);
  return { ...fake, view, user: userEvent.setup() };
}

const item = (name: string): HTMLElement => screen.getByRole('menuitem', { name });
const RING = { name: 'Меню персонажа' } as const;
const GALLERY = { name: 'Обрати персонажа' } as const;

afterEach(() => {
  cleanup();
});

describe('radial menu page', () => {
  it('translates with the locale main names in the state, and sets the page language (D-61)', () => {
    const fake = fakeApi();
    render(<MenuApp api={fake.api} translators={translators} />);
    fake.push(makeState({ locale: 'en' }));
    const en = createTranslator('en');
    expect(screen.getByRole('menu', { name: en('menu.label') })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: en('menu.item.settings') })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: t('menu.item.settings') })).toBeNull();
    expect(document.documentElement.lang).toBe('en');
    fake.push(makeState({ locale: 'uk' }));
    expect(screen.getByRole('menuitem', { name: t('menu.item.settings') })).toBeTruthy();
    expect(document.documentElement.lang).toBe('uk');
  });

  it('shows a labelled menu of the four items once the state arrives, focus on the first', () => {
    const fake = fakeApi();
    render(<MenuApp api={fake.api} translators={translators} />);
    expect(screen.queryByRole('menu')).toBeNull();
    fake.push(makeState());
    const menu = screen.getByRole('menu', { name: 'Меню персонажа' });
    expect(within(menu).getAllByRole('menuitem')).toEqual(
      ['Персонаж', 'Тихий режим', 'Налаштування', 'Сховати'].map((name) =>
        within(menu).getByRole('menuitem', { name }),
      ),
    );
    expect(document.activeElement).toBe(item('Персонаж'));
  });

  it('marks a disabled item and describes why (text shown while it is hovered or focused)', () => {
    setup();
    const quiet = screen.getByRole('menuitem', { name: 'Тихий режим', description: 'З’явиться пізніше' });
    expect(quiet.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('З’явиться пізніше')).toBeTruthy();
    expect(item('Налаштування').getAttribute('aria-disabled')).toBeNull();
  });

  it('a disabled item always carries a lock on its icon (the reason itself waits for hover / focus); enabled ones do not', () => {
    const { push } = setup();
    expect(within(item('Тихий режим')).queryByTestId('menu-lock')).not.toBeNull();
    for (const name of ['Персонаж', 'Налаштування', 'Сховати']) {
      expect(within(item(name)).queryByTestId('menu-lock')).toBeNull();
    }
    push(makeState(LOADING));
    for (const el of screen.getAllByRole('menuitem')) expect(within(el).queryByTestId('menu-lock')).not.toBeNull();
  });

  it('moves focus with the arrows, Tab / Shift+Tab, Home and End, wrapping at the ends; disabled items are reachable', async () => {
    const { user } = setup();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(item('Тихий режим'));
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(item('Налаштування'));
    await user.tab();
    expect(document.activeElement).toBe(item('Сховати'));
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(item('Персонаж'));
    await user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(item('Сховати'));
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(item('Налаштування'));
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(item('Персонаж'));
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(item('Сховати'));
    // Roving tabindex: only the focused item is in the tab order.
    expect(screen.getAllByRole('menuitem').filter((el) => el.tabIndex === 0)).toEqual([item('Сховати')]);
  });

  it('Enter and Space choose an item; a disabled one sends nothing', async () => {
    const { user, actions } = setup();
    await user.keyboard('{ArrowRight}{Enter}');
    expect(actions).toEqual([]);
    await user.keyboard('{ArrowRight}{Enter}');
    expect(actions).toEqual([{ kind: 'settings' }]);
    await user.keyboard('{ArrowRight} ');
    expect(actions).toEqual([{ kind: 'settings' }, { kind: 'hide' }]);
  });

  it('a click on the transparent backdrop closes the menu; a click on an item does not', async () => {
    const { user, actions } = setup();
    await user.click(item('Налаштування'));
    expect(actions).toEqual([{ kind: 'settings' }]);
    await user.click(screen.getByTestId('menu-backdrop'));
    expect(actions).toEqual([{ kind: 'settings' }, { kind: 'close' }]);
  });

  it('a right-click on the transparent backdrop closes the menu too', () => {
    const { actions } = setup();
    fireEvent.contextMenu(screen.getByTestId('menu-backdrop'));
    expect(actions).toEqual([{ kind: 'close' }]);
  });

  it('a click in the gallery panel padding (off the cells) does not close the menu', async () => {
    const { user, actions } = setup();
    await user.keyboard('{Enter}');
    const gallery = screen.getByRole('menu', GALLERY);
    await user.click(gallery);
    fireEvent.contextMenu(gallery);
    expect(actions).toEqual([]);
    expect(screen.getByRole('menu', GALLERY)).toBeTruthy();
  });

  it('Esc closes the menu', async () => {
    const { user, actions } = setup();
    await user.keyboard('{Escape}');
    expect(actions).toEqual([{ kind: 'close' }]);
  });

  it('Esc still works while a switch loads: the gallery first, then the menu', async () => {
    const { user, actions, push } = setup();
    await user.keyboard('{Enter}');
    push(makeState(LOADING));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', GALLERY)).toBeNull();
    expect(document.activeElement).toBe(item('Персонаж'));
    expect(actions).toEqual([]);
    await user.keyboard('{Escape}');
    expect(actions).toEqual([{ kind: 'close' }]);
  });

  it('listens for Esc once, however many states arrive', () => {
    const add = vi.spyOn(window, 'addEventListener');
    try {
      const { push } = setup();
      push(makeState(LOADING));
      push(makeState());
      expect(add.mock.calls.filter(([type]) => type === 'keydown')).toHaveLength(1);
    } finally {
      add.mockRestore();
    }
  });

  it('a later state push keeps the focus where the user arrowed it', async () => {
    const { user, push } = setup();
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(document.activeElement).toBe(item('Налаштування'));
    push(makeState({ switching: { kind: 'failed', key: 'pixmates.witch' } }));
    push(makeState());
    expect(document.activeElement).toBe(item('Налаштування'));
  });

  it('opens the gallery from the switch item: current checked and focused; Esc closes only the gallery, focus returns', async () => {
    const { user, actions } = setup();
    const switchItem = item('Персонаж');
    expect(switchItem.getAttribute('aria-haspopup')).toBe('menu');
    expect(switchItem.getAttribute('aria-expanded')).toBe('false');
    await user.keyboard('{Enter}');
    const gallery = screen.getByRole('menu', { name: 'Обрати персонажа' });
    const cells = within(gallery).getAllByRole('menuitemradio');
    expect(cells.map((el) => el.textContent)).toEqual(['Нікс', 'Ліска', 'Тецу']);
    expect(cells.map((el) => el.getAttribute('aria-checked'))).toEqual(['true', 'false', 'false']);
    expect(document.activeElement).toBe(cells[0]);
    expect(switchItem.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu', { name: 'Обрати персонажа' })).toBeNull();
    expect(document.activeElement).toBe(switchItem);
    expect(actions).toEqual([]);
  });

  it('while the gallery is open the ring is hidden from assistive tech and out of the tab order; Esc brings it back', async () => {
    const { user } = setup();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('menu', RING)).toBeNull();
    expect(screen.queryAllByRole('menuitem')).toEqual([]);
    const ring = screen
      .getAllByRole('menu', { hidden: true })
      .find((el) => el.getAttribute('aria-label') === RING.name);
    expect(ring?.hasAttribute('inert')).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.getByRole('menu', RING)).toBeTruthy();
    expect(document.activeElement).toBe(item('Персонаж'));
  });

  it('a gallery cell asks main to switch; the arrows move between cells', async () => {
    const { user, actions } = setup();
    await user.keyboard('{Enter}{ArrowRight}{ArrowRight}');
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'Тецу' }));
    await user.keyboard('{ArrowLeft}{Enter}');
    expect(actions).toEqual([{ kind: 'switch', key: 'pixmates.witch' }]);
  });

  it('while a switch loads: every item disabled with no reason, cells disabled, the loading cell announced', async () => {
    const { user, actions, push } = setup();
    await user.keyboard('{Enter}');
    push(makeState(LOADING));
    // The ring is inert under the open gallery: query it hidden.
    const items = screen.getAllByRole('menuitem', { hidden: true });
    expect(items).toHaveLength(4);
    for (const el of items) expect(el.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('З’явиться пізніше')).toBeNull();
    const cells = screen.getAllByRole('menuitemradio');
    for (const el of cells) expect(el.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('menuitemradio', { name: 'Ліска' }).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText('Завантажуємо: Ліска…')).toBeTruthy();
    await user.keyboard('{ArrowRight}{Enter}');
    await user.keyboard('{Escape}');
    await user.click(item('Сховати'));
    expect(actions).toEqual([]);
  });

  it('a failed pack is marked on its cell with a visible note, and can be tried again', async () => {
    const { user, actions } = setup(makeState({ switching: { kind: 'failed', key: 'pixmates.witch' } }));
    await user.keyboard('{Enter}');
    expect(screen.getByText('Не вдалося завантажити: Ліска')).toBeTruthy();
    const witch = screen.getByRole('menuitemradio', { name: 'Ліска', description: 'Не вдалося завантажити: Ліска' });
    await user.click(witch);
    expect(actions).toEqual([{ kind: 'switch', key: 'pixmates.witch' }]);
  });

  // Wiring only: the layout itself is tested in tests/unit/shared/radial-layout.test.ts.
  it('wiring: places each item at its radialLayout point for the anchor and innerWidth / innerHeight', () => {
    setup();
    const expected = radialLayout(
      { x: 245, y: 445 },
      { width: window.innerWidth, height: window.innerHeight },
      4,
    ).items;
    const positions = screen.getAllByRole('menuitem').map((el) => [el.style.left, el.style.top]);
    expect(positions).toEqual(expected.map((p) => [`${String(p.x)}px`, `${String(p.y)}px`]));
  });

  it('unsubscribes on unmount, and keeps one subscription under StrictMode', () => {
    const fake = fakeApi();
    const view = render(
      <StrictMode>
        <MenuApp api={fake.api} translators={translators} />
      </StrictMode>,
    );
    expect(fake.listeners.size).toBe(1);
    view.unmount();
    expect(fake.listeners.size).toBe(0);
  });

  it('every reason main may send is a message key in both locales', () => {
    for (const key of MENU_REASONS) expect(isMessageKey(key)).toBe(true);
    const en = createTranslator('en');
    for (const key of MENU_REASONS) expect(en(key)).not.toBe(key);
  });
});
