// Commit of a switch on the stage (M1-30 review): the newcomer replaces every actor on stage. A drag in progress commits
// the switch at once (SPEC §4.4), so the hand moves to the newcomer: it takes the held actor's foot pivot, held flag and
// pose, and the stage shows it at once, so there is no invisible, unhittable gap until main's frame-state for the new
// key arrives (that frame-state then replaces the carried pose as usual). Pure: `main.ts` applies the result.
import type { DragState } from './drag.ts';

/** The part of an actor the hand-over reads. */
export interface Holdable<P> {
  readonly pivot: { readonly x: number; readonly y: number };
  readonly held: boolean;
  readonly pose: P | undefined;
  /** The live marks on the actor (`fx.ts` `LiveMark`). */
  readonly marks: readonly { readonly mark: string }[];
}

/** What the newcomer takes from the actor in the hand. */
export type Carry<A extends Holdable<unknown>> = Pick<A, 'pivot' | 'held' | 'pose'>;

export interface HandOver<A extends Holdable<unknown>> {
  /** The actors to free (everything on stage but the newcomer). */
  readonly replaced: A[];
  /** The drag, now on the newcomer when it held a replaced actor. */
  readonly drag: DragState<A> | undefined;
  /** Set when the hand moved: apply it to the newcomer and show the newcomer now. */
  readonly carry: Carry<A> | undefined;
  /** The replaced actors' live covers: the newcomer takes them before its first frame-state (D-33). */
  readonly covers: A['marks'][number][];
}

export function handOver<A extends Holdable<unknown>>(
  onStage: readonly A[],
  newcomer: A,
  drag: DragState<A> | undefined,
  isCover: (mark: string) => boolean,
): HandOver<A> {
  const replaced = onStage.filter((actor) => actor !== newcomer);
  const covers = replaced.flatMap((actor) => actor.marks.filter((m) => isCover(m.mark)));
  const held = drag?.actor;
  if (drag === undefined || held === undefined || !replaced.includes(held)) {
    return { replaced, drag, carry: undefined, covers };
  }
  return {
    replaced,
    drag: { ...drag, actor: newcomer },
    carry: { pivot: held.pivot, held: held.held, pose: held.pose },
    covers,
  };
}
