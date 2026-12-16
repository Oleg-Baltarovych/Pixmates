// The radial menu page (ADR 015, UI-GUIDE §3, plan M1-31). It draws `menu:state` and sends the user's choice as
// `menu:action`; main decides what happens (switch, hide, settings, close) and closes the window. Keyboard: a roving
// focus over the items (arrows / Tab / Home / End, Enter / Space choose), the gallery is a sub-menu of the switch item
// (Esc closes it and focus returns to that item), Esc on the ring closes the menu. A click anywhere off the items and
// the gallery closes it too. Tab / Shift+Tab wrap inside the menu by design: the window is a transient popup that owns
// the keyboard while it is open (focus never leaves it; Esc or a choice ends it), as a native context menu does.
// While the gallery is open the ring is `inert` (out of the tab order, the accessibility tree and clicks).
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { MENU_GALLERY } from '../../content/menu.ts';
import { LOCALES, type Translate } from '../../i18n/translator.ts';
import { useDocumentLang, type Translators } from '../shared/locale.ts';
import type { MenuAction, MenuApi, PayloadOf } from '../../shared/ipc.ts';
import { galleryPanel, radialLayout, type Size } from '../../shared/radial-layout.ts';
import { cx } from '../shared/cx.ts';
import { Icon, type IconName } from '../shared/icons.tsx';
import styles from './Menu.module.css';

type MenuState = PayloadOf<'menu:state'>;
type Item = MenuState['items'][number];
type Cell = MenuState['characters'][number];

const ICON: Record<Item['id'], IconName> = { switch: 'swap', quiet: 'moon', settings: 'gear', hide: 'hide' };
const LABEL = {
  switch: 'menu.item.switch',
  quiet: 'menu.item.quiet',
  settings: 'menu.item.settings',
  hide: 'menu.item.hide',
} as const;
/** What a chosen item sends; `switch` opens the gallery instead, `quiet` has no action until M3. */
const ACTION: Partial<Record<Item['id'], MenuAction>> = { settings: { kind: 'settings' }, hide: { kind: 'hide' } };
const NOTE_ID = 'menu-gallery-note';

/** The window's own size (≈ 490 DIP, 492 at 125 %: Electron rounds to whole device px), kept on resize. */
function useViewport(): Size {
  const read = (): Size => ({ width: window.innerWidth, height: window.innerHeight });
  const [size, setSize] = useState(read);
  useEffect(() => {
    const onResize = (): void => {
      setSize(read());
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, []);
  return size;
}

/** Index after a roving-focus key in a list of `n` (grid of `columns`); undefined = not a navigation key. */
function moveFocus(key: string, shift: boolean, index: number, n: number, columns = 1): number | undefined {
  const wrap = (i: number): number => ((i % n) + n) % n;
  switch (key) {
    case 'ArrowRight':
      return wrap(index + 1);
    case 'ArrowLeft':
      return wrap(index - 1);
    case 'ArrowDown':
      return columns > 1 ? (index + columns < n ? index + columns : index % columns) : wrap(index + 1);
    case 'ArrowUp':
      return columns > 1
        ? index - columns >= 0
          ? index - columns
          : Math.min(n - 1, index + columns * Math.floor((n - 1 - index) / columns))
        : wrap(index - 1);
    case 'Tab':
      return wrap(index + (shift ? -1 : 1));
    case 'Home':
      return 0;
    case 'End':
      return n - 1;
    default:
      return undefined;
  }
}

/** `nameKey` is a message key by contract (`menu:state`), so every cell has a name. */
const nameOf = (t: Translate, cell: Cell): string => t(cell.nameKey);

export function MenuApp({ api, translators }: { readonly api: MenuApi; readonly translators: Translators }) {
  const [state, setState] = useState<MenuState>();
  // Main's locale (D-61); nothing renders before the first state, so the fallback is never seen.
  const t = translators[state?.locale ?? LOCALES[0]];
  useDocumentLang(state?.locale);
  const [focus, setFocus] = useState(0);
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [cellFocus, setCellFocus] = useState(0);
  const view = useViewport();
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const cellRefs = useRef<(HTMLButtonElement | null)[]>([]);
  /** Where focus goes after the next render: an item, a cell, or nowhere. */
  const pending = useRef<{ readonly kind: 'item' | 'cell'; readonly index: number } | undefined>(undefined);
  const shown = state !== undefined;

  // Subscribe before anything else; the returned unsubscribe runs on unmount (StrictMode double mount, HMR).
  useEffect(() => api.onState(setState), [api]);

  // First state only (later pushes keep the user's focus): focus the first enabled item (main focused the window).
  // Keyed on `shown`, not `state`, on purpose: a later push must not move the focus.
  useEffect(() => {
    if (!state) return;
    const first = state.items.findIndex((item) => item.enabled);
    pending.current = { kind: 'item', index: Math.max(0, first) };
    setFocus(Math.max(0, first));
  }, [shown]);

  useEffect(() => {
    const target = pending.current;
    if (!target) return;
    pending.current = undefined;
    (target.kind === 'item' ? itemRefs.current : cellRefs.current)[target.index]?.focus();
  });

  const closeGallery = (): void => {
    const index = state?.items.findIndex((item) => item.id === 'switch') ?? -1;
    setGalleryOpen(false);
    if (index >= 0) {
      setFocus(index);
      pending.current = { kind: 'item', index };
    }
  };

  // Esc: the gallery first, then the menu (main closes the window on `close`). One listener for the page's life; it
  // calls the latest handler through a ref (refreshed after each render).
  const onEscape = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    onEscape.current = () => {
      if (galleryOpen) closeGallery();
      else api.act({ kind: 'close' });
    };
  });
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onEscape.current?.();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  if (!state) return null;

  const items = state.items;
  const loading = state.switching.kind === 'loading';
  const ring = radialLayout(state.anchor, view, items.length);
  const positions = ring.items;
  const panel = galleryPanel(state.anchor, view, state.characters.length);
  const switchingCell = state.characters.find(
    (cell) => state.switching.kind !== 'none' && cell.key === state.switching.key,
  );

  const choose = (item: Item, index: number): void => {
    if (!item.enabled) return;
    if (item.id === 'switch') {
      const current = Math.max(
        0,
        state.characters.findIndex((cell) => cell.key === state.current),
      );
      setFocus(index);
      setCellFocus(current);
      setGalleryOpen(true);
      pending.current = { kind: 'cell', index: current };
      return;
    }
    const action = ACTION[item.id];
    if (action) api.act(action);
  };

  const pick = (cell: Cell): void => {
    if (loading) return;
    if (cell.key === state.current) closeGallery();
    else api.act({ kind: 'switch', key: cell.key });
  };

  const onItemsKey = (event: KeyboardEvent): void => {
    const next = moveFocus(event.key, event.shiftKey, focus, items.length);
    if (next === undefined) return;
    event.preventDefault();
    setFocus(next);
    itemRefs.current[next]?.focus();
  };

  const onCellsKey = (event: KeyboardEvent): void => {
    const next = moveFocus(event.key, event.shiftKey, cellFocus, state.characters.length, panel.columns);
    if (next === undefined) return;
    event.preventDefault();
    setCellFocus(next);
    cellRefs.current[next]?.focus();
  };

  const onBackdrop = (event: MouseEvent): void => {
    if (event.target === event.currentTarget) api.act({ kind: 'close' });
  };

  const note =
    switchingCell === undefined
      ? undefined
      : t(state.switching.kind === 'failed' ? 'menu.pack.failed' : 'menu.pack.loading', {
          name: nameOf(t, switchingCell),
        });

  return (
    <div
      className={styles.backdrop}
      data-testid="menu-backdrop"
      onClick={onBackdrop}
      onContextMenu={(event) => {
        event.preventDefault();
        onBackdrop(event);
      }}
    >
      <div
        className={cx(styles.ring, galleryOpen && styles.under)}
        style={{ left: state.anchor.x, top: state.anchor.y, width: 2 * ring.radius, height: 2 * ring.radius }}
        aria-hidden="true"
      />
      <div
        role="menu"
        aria-label={t('menu.label')}
        className={cx(styles.menu, galleryOpen && styles.under)}
        inert={galleryOpen}
        aria-hidden={galleryOpen ? true : undefined}
        onKeyDown={onItemsKey}
      >
        {items.map((item, index) => {
          const at = positions[index];
          const labelId = `menu-item-${item.id}`;
          const reason = !item.enabled && item.reason !== null ? item.reason : undefined;
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[index] = el;
              }}
              type="button"
              role="menuitem"
              className={styles.item}
              style={at ? { left: at.x, top: at.y } : undefined}
              tabIndex={index === focus ? 0 : -1}
              aria-labelledby={labelId}
              aria-describedby={reason === undefined ? undefined : `${labelId}-reason`}
              aria-disabled={item.enabled ? undefined : true}
              aria-haspopup={item.id === 'switch' ? 'menu' : undefined}
              aria-expanded={item.id === 'switch' ? galleryOpen : undefined}
              onFocus={() => {
                setFocus(index);
              }}
              onClick={() => {
                choose(item, index);
              }}
            >
              <span className={styles.icon}>
                <Icon name={ICON[item.id]} />
                {item.enabled ? null : <Icon name="lock" className={styles.lock} testId="menu-lock" />}
              </span>
              <span id={labelId} className={styles.label}>
                {t(LABEL[item.id])}
              </span>
              {reason === undefined ? null : (
                <span id={`${labelId}-reason`} className={styles.reason}>
                  {t(reason)}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {galleryOpen ? (
        <div
          role="menu"
          aria-label={t('menu.gallery')}
          className={styles.gallery}
          style={{ left: panel.x, top: panel.y, width: panel.width, height: panel.height }}
          onKeyDown={onCellsKey}
        >
          <div
            className={styles.cells}
            style={{ gridTemplateColumns: `repeat(${String(panel.columns)}, ${String(MENU_GALLERY.cellWidthDip)}px)` }}
          >
            {state.characters.map((cell, index) => {
              const current = cell.key === state.current;
              const busy = loading && cell.key === switchingCell?.key;
              const failed = state.switching.kind === 'failed' && cell.key === switchingCell?.key;
              return (
                <button
                  key={cell.key}
                  ref={(el) => {
                    cellRefs.current[index] = el;
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={current}
                  aria-disabled={loading ? true : undefined}
                  aria-busy={busy ? true : undefined}
                  aria-describedby={busy || failed ? NOTE_ID : undefined}
                  tabIndex={index === cellFocus ? 0 : -1}
                  className={cx(
                    styles.cell,
                    current && styles.current,
                    busy && styles.busy,
                    failed && styles.failedCell,
                  )}
                  onFocus={() => {
                    setCellFocus(index);
                  }}
                  onClick={() => {
                    pick(cell);
                  }}
                >
                  <span className={styles.thumb} style={{ width: cell.thumb.rect.w, height: cell.thumb.rect.h }}>
                    <img
                      src={cell.thumb.url}
                      alt=""
                      draggable={false}
                      style={{ left: -cell.thumb.rect.x, top: -cell.thumb.rect.y }}
                    />
                  </span>
                  <span className={styles.name}>{nameOf(t, cell)}</span>
                  {current ? <Icon name="check" className={styles.badge} /> : null}
                  {failed ? <Icon name="cross" className={cx(styles.badge, styles.failed)} /> : null}
                </button>
              );
            })}
          </div>
          <p id={NOTE_ID} className={styles.note} aria-live="polite">
            {note}
          </p>
        </div>
      ) : null}
    </div>
  );
}
