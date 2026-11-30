// The stage's switch slot (plan M1-30, SPEC §4.4): main names the switch target as the `incoming` entry of
// `stage:characters`; the stage builds that pack (atlas, textures, alpha mask, FX anchors) once without drawing it,
// reports its result (`stage:loaded`) on every push of that target — main de-duplicates, and an abort + re-request of
// the same pack coalesced into one payload looks unchanged here, so main must get a fresh report (M1-30 review) — frees
// a target main superseded or dropped, and hands the built actor over when main commits (the target comes back as an
// `active` entry). A failed target is remembered and re-reported, not rebuilt, until `incoming` changes or goes away.
// Every transition follows a payload from main or the end of a
// build: the stage decides nothing. `stepSlot` is pure; `SwitchSlot` runs its effects.

/** What an actor is built from: a key moved to another atlas is a different build (the stage's and the slot's key). */
export const buildSignature = (entry: { readonly key: string; readonly atlasUrl: string }): string =>
  `${entry.key}|${entry.atlasUrl}`;

/** One switch target: its pack key and what its actor is built from (`buildSignature`). */
export interface SlotTarget {
  readonly key: string;
  readonly signature: string;
}

/**
 * At most one target at a time; `token` tells the current build from a superseded one still in flight; `failed` keeps
 * the target whose build failed (nothing built, nothing to free).
 */
export type SlotState<A, T extends SlotTarget = SlotTarget> =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading'; readonly target: T; readonly token: number }
  | { readonly kind: 'ready'; readonly target: T; readonly actor: A }
  | { readonly kind: 'failed'; readonly target: T };

export interface Slot<A, T extends SlotTarget = SlotTarget> {
  readonly state: SlotState<A, T>;
  /** The last build token handed out. */
  readonly tokens: number;
}

export type SlotEvent<A, T extends SlotTarget = SlotTarget> =
  /** A `stage:characters`: its `incoming` entry (if any) and the signatures of its `active` entries. */
  | { readonly type: 'payload'; readonly incoming: T | undefined; readonly active: readonly string[] }
  | { readonly type: 'built'; readonly token: number; readonly actor: A }
  | { readonly type: 'failed'; readonly token: number }
  /** The page goes away: the ready target is freed, a build still in flight is freed when it lands. */
  | { readonly type: 'teardown' };

export type SlotEffect<A, T extends SlotTarget = SlotTarget> =
  | { readonly kind: 'build'; readonly target: T; readonly token: number }
  /** `stage:loaded` for the target (main accepts it only for its pending `incoming` key, once per request). */
  | { readonly kind: 'report'; readonly key: string; readonly ok: boolean }
  | { readonly kind: 'destroy'; readonly actor: A }
  /** Main committed the target: the actor goes on stage (the caller frees the one it replaces). */
  | { readonly kind: 'adopt'; readonly actor: A };

export function initialSlot<A, T extends SlotTarget = SlotTarget>(): Slot<A, T> {
  return { state: { kind: 'idle' }, tokens: 0 };
}

const IDLE = { kind: 'idle' } as const;

export function stepSlot<A, T extends SlotTarget = SlotTarget>(
  slot: Slot<A, T>,
  event: SlotEvent<A, T>,
): { slot: Slot<A, T>; effects: SlotEffect<A, T>[] } {
  const { state } = slot;
  switch (event.type) {
    case 'built': {
      if (state.kind === 'loading' && state.token === event.token) {
        return {
          slot: { ...slot, state: { kind: 'ready', target: state.target, actor: event.actor } },
          effects: [{ kind: 'report', key: state.target.key, ok: true }],
        };
      }
      return { slot, effects: [{ kind: 'destroy', actor: event.actor }] }; // superseded, dropped or torn down
    }
    case 'failed': {
      if (state.kind === 'loading' && state.token === event.token) {
        return {
          slot: { ...slot, state: { kind: 'failed', target: state.target } },
          effects: [{ kind: 'report', key: state.target.key, ok: false }],
        };
      }
      return { slot, effects: [] };
    }
    case 'teardown':
      return {
        slot: { ...slot, state: IDLE },
        effects: state.kind === 'ready' ? [{ kind: 'destroy', actor: state.actor }] : [],
      };
    case 'payload': {
      const effects: SlotEffect<A, T>[] = [];
      let current: SlotState<A, T> = state;
      // Committed: the target is on stage now.
      if (current.kind === 'ready' && event.active.includes(current.target.signature)) {
        effects.push({ kind: 'adopt', actor: current.actor });
        current = IDLE;
      }
      const wanted = event.incoming;
      if (current.kind !== 'idle' && current.target.signature === wanted?.signature) {
        // The same target re-pushed (size, display, reload, or an abort + re-request coalesced): the build stays, and a
        // settled result goes out again (main ignores it unless it is waiting for one).
        if (current.kind !== 'loading') {
          effects.push({ kind: 'report', key: current.target.key, ok: current.kind === 'ready' });
        }
        return { slot: { ...slot, state: current }, effects };
      }
      // Superseded or dropped (abort): free it; a build still in flight is freed when it lands (stale token).
      if (current.kind === 'ready') effects.push({ kind: 'destroy', actor: current.actor });
      if (wanted === undefined) return { slot: { ...slot, state: IDLE }, effects };
      const token = slot.tokens + 1;
      effects.push({ kind: 'build', target: wanted, token });
      return { slot: { state: { kind: 'loading', target: wanted, token }, tokens: token }, effects };
    }
  }
}

export interface SwitchSlotDeps<A, T extends SlotTarget = SlotTarget> {
  /** Builds the target's actor, hidden and off stage; a rejection must have freed whatever it built. */
  build(target: T): Promise<A>;
  destroy(actor: A): void;
  report(key: string, ok: boolean): void;
  /** A build failed (for the log); `report(key, false)` follows when the target is still the current one. */
  failed(key: string, error: unknown): void;
}

/** Runs `stepSlot` and its effects; builds settle into the slot whenever they finish. */
export class SwitchSlot<A, T extends SlotTarget = SlotTarget> {
  #slot = initialSlot<A, T>();
  readonly #deps: SwitchSlotDeps<A, T>;

  constructor(deps: SwitchSlotDeps<A, T>) {
    this.#deps = deps;
  }

  get state(): SlotState<A, T> {
    return this.#slot.state;
  }

  /** A `stage:characters`; returns the actor main committed (to put on stage), if any. */
  payload(incoming: T | undefined, active: readonly string[]): A | undefined {
    return this.#step({ type: 'payload', incoming, active });
  }

  teardown(): void {
    this.#step({ type: 'teardown' });
  }

  #step(event: SlotEvent<A, T>): A | undefined {
    const step = stepSlot(this.#slot, event);
    this.#slot = step.slot;
    let adopted: A | undefined;
    for (const effect of step.effects) {
      switch (effect.kind) {
        case 'build':
          this.#build(effect.target, effect.token);
          break;
        case 'report':
          this.#deps.report(effect.key, effect.ok);
          break;
        case 'destroy':
          this.#deps.destroy(effect.actor);
          break;
        case 'adopt':
          adopted = effect.actor;
          break;
      }
    }
    return adopted;
  }

  #build(target: T, token: number): void {
    this.#deps.build(target).then(
      (actor) => {
        this.#step({ type: 'built', token, actor });
      },
      (error: unknown) => {
        this.#deps.failed(target.key, error);
        this.#step({ type: 'failed', token });
      },
    );
  }
}
