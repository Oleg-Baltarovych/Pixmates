// Global hotkeys (plan M0-07, M1-23, M2-18; D-9, D-27, D-38): the stage toggle, "next character" and the chat, each
// bound by name.
// `globalShortcut.register` returns false when another app owns the combination; that is reported per hotkey
// (log + tray notice), never thrown, and never stops the other hotkey from working.
export interface ShortcutApi {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  unregisterAll(): void;
}

export const HOTKEY_NAMES = ['toggle', 'next', 'chat'] as const;
export type HotkeyName = (typeof HOTKEY_NAMES)[number];

/** Default accelerators: show/hide (D-9, SPEC §8), the next character (D-27, SPEC §4.4), the chat (D-38, SPEC §6.1). */
export const HOTKEYS: Readonly<Record<HotkeyName, string>> = {
  toggle: 'Control+Alt+P',
  next: 'Control+Alt+N',
  chat: 'Control+Shift+Space',
};

export type HotkeyStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'registered'; readonly accelerator: string }
  | {
      readonly kind: 'conflict';
      readonly accelerator: string;
    };

/**
 * `onPress` once per hold: Windows sends a held global shortcut again and again (autorepeat, `WM_HOTKEY` without
 * `MOD_NOREPEAT`), so a press runs it only after `quietMs` without any press, and every press, dropped or not, starts
 * the gap again. A clock that stepped back never locks it.
 */
export function onePerHold(now: () => number, quietMs: number, onPress: () => void): () => void {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const at = now();
    const repeat = at >= last && at - last < quietMs;
    last = at;
    if (!repeat) onPress();
  };
}

export type HotkeyStatuses = Readonly<Record<HotkeyName, HotkeyStatus>>;

const IDLE: HotkeyStatus = { kind: 'idle' };

export class HotkeyService {
  readonly #api: ShortcutApi;
  readonly #status = new Map<HotkeyName, HotkeyStatus>();

  constructor(api: ShortcutApi) {
    this.#api = api;
  }

  /** Every hotkey's status (`idle` = never bound or disposed). */
  statuses(): HotkeyStatuses {
    return {
      toggle: this.#status.get('toggle') ?? IDLE,
      next: this.#status.get('next') ?? IDLE,
      chat: this.#status.get('chat') ?? IDLE,
    };
  }

  /** (Re)binds `name`; its previous binding is released first, so calling it again is safe. */
  bind(name: HotkeyName, accelerator: string, onPress: () => void): HotkeyStatus {
    const previous = this.#status.get(name);
    if (previous?.kind === 'registered') this.#api.unregister(previous.accelerator);
    const ok = this.#api.register(accelerator, onPress);
    const status: HotkeyStatus = ok ? { kind: 'registered', accelerator } : { kind: 'conflict', accelerator };
    this.#status.set(name, status);
    if (!ok) console.warn(`[hotkeys] ${name} ${accelerator} is taken by another application`);
    return status;
  }

  /** On `will-quit`. */
  dispose(): void {
    this.#api.unregisterAll();
    this.#status.clear();
  }
}
