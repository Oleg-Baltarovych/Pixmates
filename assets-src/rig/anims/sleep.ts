// sleep (8 @ 2): dozing seated (the sit_edge lower body, hem lift and seat anchor via SEATED), slumped — the torso
// leans 1 px aside and 1 px down, arms limp on the thighs, head bowed further; one slow breath per 4 s loop with
// overlap: the head (+ hair, helmet, ears, hat) leads the inhale by one frame and the shoulders, arms and bib follow;
// on the exhale the shoulders drop first and the head one frame later. Every step is 1 px, the feet and hem stay
// planted; 8 frames = the stage's 2-fps sleep cap, so no frame is dropped. The chest colour shift runs from the
// head's lift to the shoulders' drop. Closed eyes (Zzz is an FX mark).
import type { RigAnim } from '../types.ts';
import { frame, o } from './kit.ts';
import { SEATED } from './sit_edge.ts';

const BREATH = [0, 0, 1, 1, 1, 0, 0, 0] as const;
/** Chest (shoulders, arms, bib, neck) rise: one frame after the head, dropping one frame before it. */
const CHEST_RISE = [0, 0, 0, -1, -1, 0, 0, 0] as const;
/** Head rise relative to the chest: total head lift = chest + this = frames 2–5. */
const HEAD_LEAD = [0, 0, -1, 0, 0, -1, 0, 0] as const;

export const SLEEP: RigAnim = {
  name: 'sleep',
  fps: 2,
  loop: true,
  anchor: 'seat',
  frames: BREATH.map((b, i) =>
    frame({
      ...SEATED,
      arms: 'limp',
      face: 'sleep',
      joints: { chest: o(1, 1 + (CHEST_RISE[i] ?? 0)), head: o(1, 1 + (HEAD_LEAD[i] ?? 0)) },
      breath: b,
    }),
  ),
};
