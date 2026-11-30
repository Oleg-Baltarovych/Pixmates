// Stage renderer (plan M0-06 variant A, M-ART MA-11, M1-27): a transparent overlay on the work area. Main pushes the
// character(s) to draw (`stage:characters`) and what the active one shows (`stage:frame-state`: anim, facing,
// playback, motion from `sinceMs`); the stage draws it and decides nothing (rules/render.md). Frames come from elapsed
// time on a frame timer that sleeps until the next frame or stride; the Pixi ticker runs only during a flight or a
// drag; a still single-frame pose, a held one-shot or `visible: false` keeps nothing running (ADR 007, SPEC §3.3).
// Dev (`--art-lineup` / `--anim-cycle`): every actor plays `DEV_ANIM_CYCLE` in place and frame-states are ignored.
// A switch (M1-30): main names the target as the `incoming` entry; it is built off stage (`switch-slot.ts`), reported
// with `stage:loaded`, and put on stage in place of the old actor when main commits it (it comes back as `active`).
import 'pixi.js/unsafe-eval'; // first: strict CSP has no 'unsafe-eval'; swaps Pixi's generated shader code for static code
// Named imports only; `skipExtensionImports` below stops Pixi from loading its browser bundle at init.
import { Application, Sprite, Texture } from 'pixi.js';
import { NEAR_SAMPLES } from '../../content/cursor.ts';
import {
  DEV_ANIM_CYCLE,
  DRAG_FPS,
  DRAG_STALL_MS,
  STAGE_FPS,
  STAGE_LAYOUT_DIP,
  WALK_TRAVEL,
} from '../../content/stage.ts';
import { resolveAnim } from '../../shared/anim.ts';
import type { PayloadOf } from '../../shared/ipc.ts';
import { MS_PER_S } from '../../shared/motion.ts';
import { RateGate } from '../../shared/rate-gate.ts';
import { pingMain } from '../shared/ping.ts';
import { stageWindowApi } from '../shared/window-api.ts';
import { createActor, destroyActor, openAtlasCount, type Actor, type Entry, type Pose } from './actor.ts';
import { restAnchorY, snapDip, spriteTopLeft } from './anchor.ts';
import { stepDrag, type DragEffect, type DragEvent, type DragState } from './drag.ts';
import { planFrame, type FramePlan } from './frame-plan.ts';
import {
  coverOffsetOf,
  coverTopLeft,
  isCoverMark,
  markOffsetOf,
  markTopLeft,
  planMarks,
  receiveMarks,
  shownAnchor,
  type LiveMark,
} from './fx.ts';
import { createFxAtlas, destroyFxAtlas, type FxAtlas } from './fx-atlas.ts';
import { hitChange, isNear, leftNear, topHit } from './hit-test.ts';
import { isNewer, toStageClock } from './motion.ts';
import { handOver } from './hand-over.ts';
import { buildSignature, SwitchSlot, type SlotTarget } from './switch-slot.ts';
import { devStepMs, playFps } from './timing.ts';

type Payload = PayloadOf<'stage:characters'>;
type FrameState = PayloadOf<'stage:frame-state'>;

const bridge = stageWindowApi();
const api = bridge.stage;
/** The stage clock: monotonic, so a wall-clock change never moves an animation (`motion.ts`). */
const clock = (): number => performance.now();
/** Set once the page is replaced (HMR) or unloaded: every step of `start()` that resumes after an await stops. */
let disposed = false;
/** Read through a call: TypeScript would otherwise keep a narrowing of `disposed` across an await. */
const isDisposed = (): boolean => disposed;

// Subscribe before any await: main pushes on did-finish-load, which can fire while Pixi initialises.
let latest: Payload = { entries: [], fx: null, animCycle: false };
let onPayload = (): void => undefined;
/** The newest frame-state with its start converted once, at receipt, to the stage clock (and both clocks then). */
let frame:
  { readonly state: FrameState; readonly start: number; readonly wallMs: number; readonly monoMs: number } | undefined;
let onFrame = (): void => undefined;
const teardown: (() => void)[] = [
  api.onCharacters((payload) => {
    latest = payload;
    onPayload();
  }),
  api.onFrameState((state) => {
    if (!isNewer(state.seq, frame?.state.seq)) return; // late or out of order
    const wallMs = Date.now();
    const monoMs = clock();
    frame = { state, start: toStageClock(state.sinceMs, wallMs, monoMs), wallMs, monoMs };
    onFrame();
  }),
];

if (import.meta.env.DEV) {
  const onViolation = (event: SecurityPolicyViolationEvent): void => {
    console.warn(`[csp] ${event.violatedDirective} blocked ${event.blockedURI || '(inline)'}`);
  };
  document.addEventListener('securitypolicyviolation', onViolation);
  teardown.push(() => {
    document.removeEventListener('securitypolicyviolation', onViolation);
  });
}

async function start(): Promise<void> {
  const app = new Application();
  await app.init({
    backgroundAlpha: 0,
    antialias: false,
    autoStart: false,
    sharedTicker: false,
    resolution: window.devicePixelRatio,
    autoDensity: true,
    roundPixels: true,
    preference: 'webgl',
    skipExtensionImports: true,
  });
  if (isDisposed()) {
    app.destroy(); // unloaded while Pixi initialised: nothing below was set up, nothing else to undo
    return;
  }
  document.body.appendChild(app.canvas);
  app.ticker.maxFPS = DRAG_FPS;

  let actors: Actor[] = [];
  let builtFor = '';
  /** The shared FX marks atlas (M1-29); undefined = none (no marks drawn). */
  let fxAtlas: FxAtlas | undefined;
  let fxBuiltFor = '';
  let renderQueued = false;
  let dragging = false;
  /** Last click-through report: the cursor is over an opaque pixel of a shown actor. */
  let overOpaque = false;
  // Drag 1:1 with the pointer (the pointer owns the foot pivot); a press without travel is a click. The lifecycle is
  // `drag.ts` (pure); `stall` ends a drag no pointer event has touched for `DRAG_STALL_MS` (M1-28).
  let drag: DragState<Actor> | undefined;
  let stall: ReturnType<typeof setTimeout> | undefined;
  /** Renders once on demand; while the ticker runs it renders every tick itself. */
  const render = (): void => {
    if (app.ticker.started || renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      if (!isDisposed()) app.render();
    });
  };
  const pixelDip = (actor: Actor): number => actor.scale / window.devicePixelRatio;

  /** The ticker runs only while a flight or a drag moves a visible actor. */
  const syncTicker = (): void => {
    const wanted = dragging || actors.some((a) => a.continuous && a.sprite.visible);
    if (wanted && !app.ticker.started) app.ticker.start();
    if (!wanted && app.ticker.started) {
      app.ticker.stop();
      render(); // the last position
    }
  };

  // Click-through: report only changes of "over an opaque pixel of any character" (main toggles ignore, ≤ 30 Hz).
  // Re-checked on every mouse move and after every pose or pivot change, at the last known cursor point.
  /** Last cursor point on the stage (DIP); undefined once it left the window. */
  let cursor: { x: number; y: number } | undefined;
  const hitTargets = () =>
    actors.map((actor) => ({
      actor,
      mask: actor.mask,
      rect: actor.rect,
      x: actor.sprite.x,
      y: actor.sprite.y,
      pixelDip: pixelDip(actor),
      visible: actor.sprite.visible,
    }));
  const actorAt = (x: number, y: number): Actor | undefined => topHit(hitTargets(), x, y)?.actor;
  /** Reports a click-through change at the cursor; the pointer owns the window while dragging. */
  const rehit = (): void => {
    if (drag) return;
    const next = hitChange(overOpaque, cursor, hitTargets());
    if (next === null) return;
    overOpaque = next;
    api.reportHit(next);
  };

  // Near-cursor samples (M1-28): `pointer` while the cursor is within `NEAR_SAMPLES.marginArt` of a shown character
  // (none while hidden or dragged: the core ignores the hand then), throttled to what main accepts; one
  // `pointer-leave` when it stops being near. Main stamps each sample at receipt (the core's clock, M1-10).
  const nearGate = new RateGate(NEAR_SAMPLES.hz, NEAR_SAMPLES.burst);
  /** A `pointer` sample went out since the last `pointer-leave`. */
  let nearSent = false;
  const leaveNear = (): void => {
    if (!nearSent) return;
    nearSent = false;
    api.sendInput({ kind: 'pointer-leave' });
  };
  const sampleNear = (x: number, y: number, at: number): void => {
    if (drag?.moved === true || !isNear(hitTargets(), x, y, NEAR_SAMPLES.marginArt)) {
      leaveNear();
      return;
    }
    if (!nearGate.pass(at)) return;
    nearSent = true;
    api.sendInput({ kind: 'pointer', x, y });
  };

  /** Puts the sprite (and the dev label) where the pivot and the shown animation's anchor say. */
  const place = (actor: Actor, anim: string): void => {
    const anchor = actor.entry.animations[anim]?.anchor ?? actor.entry.anchor;
    const { w, h } = actor.entry.frameSize;
    const rest = actor.pose?.rest ?? 'anchor';
    const dip = pixelDip(actor);
    actor.sprite.scale.set(dip);
    const at = spriteTopLeft({
      pivotX: actor.pivot.x,
      pivotY: actor.pivot.y,
      anchorX: anchor.x,
      anchorY: restAnchorY(rest, anchor.y, actor.lowestRows.get(anim), h),
      frameW: w,
      frameH: h,
      pixelDip: dip,
      mirrored: actor.mirrored,
      dpr: window.devicePixelRatio,
    });
    actor.sprite.position.set(at.x, at.y);
    const label = actor.label;
    if (label) {
      const dpr = window.devicePixelRatio;
      label.scale.set(Math.max(1, Math.round(actor.scale / 2)) / dpr);
      label.position.set(
        snapDip(at.x + (w * dip - label.width) / 2, dpr),
        snapDip(Math.max(0, at.y - label.height - STAGE_LAYOUT_DIP.labelGap), dpr),
      );
    }
  };

  /**
   * Draws the actor's live marks over the frame `plan` shows (M1-29): each on its own frame clock, at the frame's FX
   * anchor + the mark's offset, at the character's scale; covers (D-33) from the foot pivot, never mirrored, above the
   * marks (`zIndex`); nothing while the actor shows nothing. Returns ms until a mark changes frame or ends (null =
   * never).
   */
  const placeMarks = (actor: Actor, plan: FramePlan, now: number): number | null => {
    const atlas = fxAtlas;
    const marks = plan.kind === 'show' && atlas ? planMarks(actor.marks, atlas.strips, now, STAGE_FPS.max) : undefined;
    const drawn = new Set<string>();
    if (marks && atlas && plan.kind === 'show') {
      const anchor = shownAnchor(
        actor.anchors.get(plan.name) ?? [],
        plan.index,
        actor.entry.frameSize.w,
        plan.mirrored,
      );
      const dip = pixelDip(actor);
      const dpr = window.devicePixelRatio;
      for (const { mark, index } of marks.shown) {
        const texture = atlas.textures.get(mark)?.[index];
        if (!texture) continue;
        const cover = isCoverMark(mark);
        let at: { readonly x: number; readonly y: number } | undefined;
        if (cover) {
          const offset = coverOffsetOf(mark);
          const strip = Object.hasOwn(atlas.entry.covers, mark) ? atlas.entry.covers[mark] : undefined;
          if (offset && strip) {
            const { w, h } = strip.frameSize;
            at = coverTopLeft({ pivot: actor.pivot, offset, w, h, pixelDip: dip, dpr });
          }
        } else {
          const offset = markOffsetOf(mark);
          if (anchor && offset) {
            at = markTopLeft({
              frameX: actor.sprite.x,
              frameY: actor.sprite.y,
              anchor,
              offset,
              mirrored: plan.mirrored,
              markW: atlas.entry.frameSize.w,
              markH: atlas.entry.frameSize.h,
              pixelDip: dip,
              dpr,
            });
          }
        }
        if (!at) continue;
        let sprite = actor.markSprites.get(mark);
        if (!sprite) {
          sprite = new Sprite(texture);
          // Covers hide the swap: above every mark (the layer itself is above the body).
          sprite.zIndex = cover ? 1 : 0;
          actor.markSprites.set(mark, sprite);
          actor.fxLayer.addChild(sprite);
        }
        sprite.texture = texture;
        sprite.scale.set(dip);
        sprite.position.set(at.x, at.y);
        sprite.visible = true;
        drawn.add(mark);
      }
    }
    for (const [mark, sprite] of actor.markSprites) if (!drawn.has(mark)) sprite.visible = false;
    return marks?.wakeInMs ?? null;
  };

  /** Shows `actor.pose` at `now` (frame, mirror, pivot) and sleeps until the next frame or stride (`planFrame`). */
  const refresh = (actor: Actor, now = clock()): void => {
    clearTimeout(actor.frameTimer);
    actor.frameTimer = undefined;
    const plan = planFrame({
      pose: actor.pose,
      visible: actor.sprite.visible,
      held: actor.held,
      entry: actor.entry,
      now,
      caps: STAGE_FPS,
      walkFps: WALK_TRAVEL.fps,
    });
    actor.continuous = plan.kind === 'show' && plan.continuous;
    syncTicker();
    if (plan.kind === 'show') {
      actor.mirrored = plan.mirrored;
      const texture = (plan.mirrored ? actor.mirroredTextures : actor.textures).get(plan.name)?.[plan.index];
      if (texture) actor.sprite.texture = texture;
      actor.rect = plan.rect;
      if (plan.pivot) actor.pivot = plan.pivot;
      place(actor, plan.name);
    }
    const markWake = placeMarks(actor, plan, now);
    render();
    rehit();
    // The character moved away from (or hid under) a still cursor: the hover ends without a mouse move.
    if (leftNear(nearSent, cursor, hitTargets(), NEAR_SAMPLES.marginArt)) leaveNear();
    if (plan.kind === 'none' || plan.continuous) return;
    // The body's next frame or stride, or a mark's (its own fps) or its end: one timer, to the earliest.
    const waits = [plan.wakeInMs, markWake].filter((ms): ms is number => ms !== null);
    if (waits.length === 0) return;
    actor.frameTimer = setTimeout(
      () => {
        refresh(actor);
      },
      Math.max(1, Math.ceil(Math.min(...waits))),
    );
  };

  const showActor = (actor: Actor, shown: boolean): void => {
    actor.sprite.visible = shown;
    if (actor.label) actor.label.visible = shown;
    if (!shown) render();
    refresh(actor);
  };

  /**
   * The frame-state for the active actor (product mode); entries it does not name keep their pose. Returns false when
   * no actor on stage is the one it names (none yet, or the frame-state still names the character just replaced).
   */
  const applyFrame = (): boolean => {
    if (!frame || latest.animCycle) return false;
    const { state, start } = frame;
    const actor = actors.find((a) => a.id === state.key);
    if (!actor) return false; // not built yet (applied after the build or the switch adopt)
    actor.pose = {
      anim: state.anim,
      facing: state.facing,
      playback: state.playback,
      motion: state.motion,
      start,
      rest: state.rest,
    };
    // Listed again unchanged = keeps its clock; not listed = gone (a null-`untilMs` Zzz ends at the next Show / hide).
    actor.marks = receiveMarks(actor.marks, state.fx, frame.wallMs, frame.monoMs);
    actor.held = actor.held && dragging; // a drop holds the pivot until main's answer to it
    showActor(actor, state.visible);
    if (!state.visible) leaveNear(); // hidden: nothing is near, the trail no longer describes one motion
    return true;
  };
  onFrame = (): void => {
    applyFrame();
  };

  /** Dev cycle (MA-33 travel preview) in place: one `DEV_ANIM_CYCLE` step, then the next after its loops. */
  const cycle = (actor: Actor, stepIndex: number): void => {
    const step = DEV_ANIM_CYCLE[stepIndex % DEV_ANIM_CYCLE.length];
    if (!step) return;
    actor.cycleStep = stepIndex % DEV_ANIM_CYCLE.length;
    const pose: Pose = {
      anim: step.anim,
      facing: step.face ?? 'front',
      playback: 'fwd',
      motion: { kind: 'still', x: actor.pivot.x, y: actor.pivot.y },
      start: clock(),
      rest: 'anchor',
    };
    actor.pose = pose;
    refresh(actor);
    const name = resolveAnim(step.anim, actor.entry);
    const anim = name === undefined ? undefined : actor.entry.animations[name];
    if (name === undefined || !anim) return;
    actor.cycleTimer = setTimeout(
      () => {
        cycle(actor, stepIndex + 1);
      },
      devStepMs(anim, playFps(name, anim.fps, STAGE_FPS), step.loops),
    );
  };

  /** Dev lineup, once per build: standing on the overlay's bottom edge, right-aligned, A…D left to right. */
  const lineUp = (): void => {
    let right = app.screen.width - STAGE_LAYOUT_DIP.rightMargin;
    for (const actor of [...actors].reverse()) {
      const width = actor.entry.frameSize.w * pixelDip(actor);
      const left = Math.max(0, right - width);
      actor.pivot = { x: left + actor.entry.anchor.x * width, y: app.screen.height };
      right = left - STAGE_LAYOUT_DIP.lineupGap;
    }
  };

  const layout = (): void => {
    for (const actor of actors) refresh(actor);
    render();
  };

  const destroyActors = (): void => {
    for (const actor of actors) destroyActor(actor);
    actors = [];
    syncTicker();
  };

  /** Unhooks every mark sprite from the atlas textures (before they are freed) and drops the atlas. */
  const dropFxAtlas = (): void => {
    for (const actor of actors) {
      for (const sprite of actor.markSprites.values()) {
        sprite.texture = Texture.EMPTY;
        sprite.visible = false;
      }
    }
    if (fxAtlas) destroyFxAtlas(fxAtlas);
    fxAtlas = undefined;
  };
  /** (Re)builds the FX atlas when `stage:characters.fx` changed; a failure is logged and leaves no marks. */
  const syncFxAtlas = async (entry: Payload['fx']): Promise<void> => {
    const signature = entry === null ? '' : JSON.stringify(entry);
    if (signature === fxBuiltFor) return;
    dropFxAtlas();
    fxBuiltFor = signature;
    if (entry === null) return;
    try {
      const built = await createFxAtlas(entry);
      if (isDisposed()) {
        destroyFxAtlas(built);
        return;
      }
      fxAtlas = built;
    } catch (error) {
      console.error(`[stage] fx: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // The switch target (M1-30): built hidden and off stage, never drawn before main commits it.
  const switchSlot = new SwitchSlot<Actor, SlotTarget & { readonly entry: Entry }>({
    build: (target) => createActor(target.entry),
    destroy: destroyActor,
    report: (key, ok) => {
      api.reportLoaded(key, ok);
    },
    failed: (key, error) => {
      console.error(`[stage] ${key}: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
  /**
   * Main committed the switch: the target replaces the actor(s) on stage, which are freed (the FX atlas stays). A drag
   * in progress moves to the newcomer (SPEC §4.4: a drag commits at once), which is drawn at once at the held pivot
   * with the held pose until main's frame-state for it arrives (`hand-over.ts`).
   */
  const adopt = (actor: Actor, entries: readonly Entry[]): void => {
    const swap = handOver(actors, actor, drag, isCoverMark);
    drag = swap.drag;
    for (const old of swap.replaced) destroyActor(old);
    actors = [actor];
    // The cloud over the swap keeps its clock: the newcomer's frame-state lists it with the same end (D-33).
    actor.marks = swap.covers;
    syncTicker();
    if (import.meta.env.DEV) logSwap(actor.id, swap.covers);
    builtFor = buildSignature(actor.entry);
    actor.scale = entries.find((e) => e.key === actor.id)?.scale ?? actor.scale;
    if (swap.carry) {
      actor.pivot = swap.carry.pivot;
      actor.held = swap.carry.held;
      actor.pose = swap.carry.pose;
    }
    app.stage.addChild(actor.sprite);
    if (actor.label) app.stage.addChild(actor.label);
    app.stage.addChild(actor.fxLayer);
    if (!applyFrame() && swap.carry) showActor(actor, true);
  };
  /**
   * Dev swap log: decoded character atlases still open right after a swap (M1-30 leak check; on stage: 1), and where
   * the switch cover cloud was when the newcomer took over (D-33: inside the opaque frames).
   */
  const logSwap = (to: string, covers: readonly LiveMark[]): void => {
    const now = clock();
    const clouds = covers.map(({ mark, start }) => {
      const strip = Object.hasOwn(fxAtlas?.strips ?? {}, mark) ? fxAtlas?.strips[mark] : undefined;
      const elapsed = now - start;
      const index = strip ? Math.floor((elapsed * Math.min(strip.fps, STAGE_FPS.max)) / MS_PER_S) : -1;
      return `, cover ${mark} ${elapsed.toFixed(0)} ms (frame ${String(index)})`;
    });
    console.info(`[stage] switch to ${to}: open character atlases ${String(openAtlasCount())}${clouds.join('')}`);
  };

  let building = Promise.resolve();
  const apply = (): void => {
    building = building.then(async () => {
      if (isDisposed()) return; // queued before the teardown destroyed the app
      app.renderer.resolution = window.devicePixelRatio;
      const payload = latest;
      // The characters on stage now; the switch target (`incoming`) goes to the switch slot, built off stage.
      const entries = payload.entries.filter((e) => e.slot === 'active');
      const incoming = payload.entries.find((e) => e.slot === 'incoming');
      const adopted = switchSlot.payload(
        incoming && { key: incoming.key, signature: buildSignature(incoming), entry: incoming },
        entries.map(buildSignature),
      );
      if (adopted) adopt(adopted, entries);
      const signature = entries.map(buildSignature).join(';');
      // Rebuild only when the set of packs changes: a failed atlas is not retried on every nudge or display event.
      // No fallback art: a failed entry is just not drawn (logged), the others still are.
      if (signature !== builtFor) {
        destroyActors();
        const settled = await Promise.allSettled(entries.map((e) => createActor(e)));
        if (isDisposed()) {
          for (const result of settled) if (result.status === 'fulfilled') destroyActor(result.value);
          return;
        }
        actors = settled.flatMap((result, i) => {
          if (result.status === 'fulfilled') return [result.value];
          const reason: unknown = result.reason;
          const name = entries[i]?.key ?? '?';
          console.error(`[stage] ${name}: ${reason instanceof Error ? reason.message : String(reason)}`);
          return [];
        });
        builtFor = signature;
        for (const actor of actors) {
          app.stage.addChild(actor.sprite);
          if (actor.label) app.stage.addChild(actor.label);
          app.stage.addChild(actor.fxLayer);
        }
        if (payload.animCycle) {
          lineUp();
          for (const actor of actors) {
            actor.sprite.visible = true;
            if (actor.label) actor.label.visible = true;
            cycle(actor, 0);
          }
        } else {
          applyFrame();
        }
      } else {
        for (const actor of actors) {
          actor.scale = entries.find((e) => e.key === actor.id)?.scale ?? actor.scale;
        }
      }
      await syncFxAtlas(payload.fx);
      if (isDisposed()) return;
      layout();
      document.body.dataset['ready'] = 'true';
    });
  };
  onPayload = apply;
  // Pixel discipline (art-director round 1, item 12): the canvas backing store must equal the window's device-pixel
  // box exactly. `resizeTo: window` sized it from `innerWidth/innerHeight`, which are whole CSS px: at 125 % a work
  // area of 1032 device px is 825.6 CSS px, reported as 826, so the backing store (1032.5 → 1033 px) was stretched
  // back onto 1032 device px — a non-integer resample of every sprite. `devicePixelContentBoxSize` gives the exact
  // device box; the CSS size is set from it (fractional CSS px allowed), so one texel maps to `scale` device px.
  const fit = (deviceW: number, deviceH: number): void => {
    const dpr = window.devicePixelRatio;
    app.renderer.resolution = dpr;
    app.renderer.resize(deviceW / dpr, deviceH / dpr);
    layout();
  };
  const observer = new ResizeObserver((entries) => {
    const box = entries[0]?.devicePixelContentBoxSize[0];
    const dpr = window.devicePixelRatio;
    if (box) fit(box.inlineSize, box.blockSize);
    else fit(Math.round(window.innerWidth * dpr), Math.round(window.innerHeight * dpr));
  });
  observer.observe(document.body, { box: 'device-pixel-content-box' });

  // A flight is sampled on every tick (the drag moves the sprite from pointer events; the ticker renders it).
  const onTick = (): void => {
    const now = clock();
    for (const actor of actors) if (actor.continuous) refresh(actor, now);
  };
  app.ticker.add(onTick);

  const onMouseMove = (event: MouseEvent): void => {
    cursor = { x: event.clientX, y: event.clientY };
    rehit();
    sampleNear(event.clientX, event.clientY, event.timeStamp);
  };
  const onMouseLeave = (): void => {
    cursor = undefined;
    rehit();
    leaveNear();
  };

  const onDragEffect = (effect: DragEffect<Actor>): void => {
    switch (effect.kind) {
      case 'capture':
        app.canvas.setPointerCapture(effect.pointerId);
        return;
      case 'arm-stall':
        clearTimeout(stall);
        // A 30 s still hold ends the drag silently by design (zero fling, no click): a lost `pointerup` never
        // leaves the core in `drag`, and nobody holds a character perfectly still that long on purpose.
        stall = setTimeout(() => {
          stall = undefined;
          runDrag({ type: 'stall' });
        }, DRAG_STALL_MS);
        return;
      case 'clear-stall':
        clearTimeout(stall);
        stall = undefined;
        return;
      case 'drag-start':
        effect.actor.held = true;
        dragging = true;
        leaveNear(); // the hand, not a gesture: the trail before the pick-up is done
        api.sendInput({ kind: 'drag-start' });
        syncTicker();
        return;
      case 'follow':
        effect.actor.pivot = effect.pivot;
        refresh(effect.actor);
        return;
      case 'drag-end':
        // The foot pivot where the sprite was dropped and the release fling (a forced end: zero). The actor stays
        // held there until main's next frame-state (the fall or landing from it).
        api.sendInput({ kind: 'drag-end', x: effect.x, y: effect.y, vx: effect.vx, vy: effect.vy });
        return;
      case 'click':
        api.sendInput({ kind: 'click' });
        return;
      case 'end': {
        const { actor } = effect;
        dragging = false;
        if (app.canvas.hasPointerCapture(effect.pointerId)) app.canvas.releasePointerCapture(effect.pointerId);
        syncTicker();
        if (effect.moved && latest.animCycle && actor.pose) {
          // No core in the dev cycle: the actor stays where it was dropped.
          actor.pose = { ...actor.pose, motion: { kind: 'still', ...actor.pivot } };
          actor.held = false;
        }
        if (effect.cursor) cursor = effect.cursor;
        overOpaque = !overOpaque; // force a fresh report for where the cursor is now
        rehit();
        return;
      }
    }
  };
  /** One step of the drag lifecycle; the state is updated before `end` runs (its hit re-check needs no drag). */
  const runDrag = (event: DragEvent<Actor>): void => {
    const step = stepDrag(drag, event);
    for (const effect of step.effects) {
      if (effect.kind === 'end') drag = step.state;
      onDragEffect(effect);
    }
    drag = step.state;
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (drag) return; // one drag at a time: no hit-test for a second pointer or button
    const actor = event.button === 0 ? actorAt(event.clientX, event.clientY) : undefined;
    runDrag({
      type: 'down',
      pointerId: event.pointerId,
      button: event.button,
      x: event.clientX,
      y: event.clientY,
      t: event.timeStamp,
      actor,
      pivot: actor?.pivot ?? { x: event.clientX, y: event.clientY },
    });
  };
  const pointerAt = (type: 'move' | 'up', event: PointerEvent): DragEvent<Actor> => ({
    type,
    pointerId: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    t: event.timeStamp,
  });
  const onPointerMove = (event: PointerEvent): void => {
    runDrag(pointerAt('move', event));
  };
  const onPointerUp = (event: PointerEvent): void => {
    runDrag(pointerAt('up', event));
  };
  // A drag without a valid release (M1-28): cancelled by the system, capture lost, the window lost focus — dropped at
  // the last point with zero fling, never leaving the core in `drag`. A press that never moved just ends (no click).
  const onPointerLost = (event: PointerEvent): void => {
    runDrag({ type: 'cancel', pointerId: event.pointerId });
  };
  const onBlur = (): void => {
    runDrag({ type: 'blur' });
  };
  // Right-click (M1-25/28): never the browser menu; over an opaque pixel of the character, the radial menu. The hit
  // is re-checked at this point first, so main has `stage:hit {overOpaque: true}` before the `context-menu` (main
  // also checks its own cursor against the character's shown frame).
  const onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
    if (drag) return;
    cursor = { x: event.clientX, y: event.clientY };
    rehit();
    if (overOpaque) api.sendInput({ kind: 'context-menu' });
  };
  window.addEventListener('mousemove', onMouseMove);
  // `mouseleave` does not bubble and `window` is not an element, so Chromium never fires it there; it does fire on the
  // root element when the pointer leaves the viewport (UI Events: the leave chain ends at the root, relatedTarget null).
  const root = document.documentElement;
  root.addEventListener('mouseleave', onMouseLeave);
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerLost);
  app.canvas.addEventListener('lostpointercapture', onPointerLost);
  window.addEventListener('blur', onBlur);
  window.addEventListener('contextmenu', onContextMenu);

  teardown.push(() => {
    window.removeEventListener('mousemove', onMouseMove);
    root.removeEventListener('mouseleave', onMouseLeave);
    window.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerLost);
    app.canvas.removeEventListener('lostpointercapture', onPointerLost);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('contextmenu', onContextMenu);
    // HMR / pagehide mid-drag: main keeps the core as it was on a reload (it only re-pushes characters and the last
    // frame-state), so the drag is dropped here at its last pivot with zero fling.
    runDrag({ type: 'teardown' });
    observer.disconnect();
    app.ticker.remove(onTick);
    destroyActors();
    switchSlot.teardown();
    dropFxAtlas();
    app.destroy();
  });
  apply();
  console.info(`[stage] main: ${await pingMain(bridge)}`);
}

// Every subscription and listener above is undone when the page module is replaced (HMR) or unloaded.
const dispose = (): void => {
  disposed = true;
  for (const undo of teardown.splice(0)) undo();
};
import.meta.hot?.dispose(dispose);
window.addEventListener('pagehide', dispose, { once: true });

void start();
