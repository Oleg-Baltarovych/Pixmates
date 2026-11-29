// Stage renderer (plan M0-06 variant A, M-ART MA-11, M1-27): a transparent overlay on the work area. Main pushes the
// character(s) to draw (`stage:characters`) and what the active one shows (`stage:frame-state`: anim, facing,
// playback, motion from `sinceMs`); the stage draws it and decides nothing (rules/render.md). Frames come from elapsed
// time on a frame timer that sleeps until the next frame or stride; the Pixi ticker runs only during a flight or a
// drag; a still single-frame pose, a held one-shot or `visible: false` keeps nothing running (ADR 007, SPEC §3.3).
// Dev (`--art-lineup` / `--anim-cycle`): every actor plays `DEV_ANIM_CYCLE` in place and frame-states are ignored.
import 'pixi.js/unsafe-eval'; // first: strict CSP has no 'unsafe-eval'; swaps Pixi's generated shader code for static code
// Named imports only; `skipExtensionImports` below stops Pixi from loading its browser bundle at init.
import { Application } from 'pixi.js';
import {
  CLICK_SLOP_DIP,
  DEV_ANIM_CYCLE,
  DRAG_FPS,
  STAGE_FPS,
  STAGE_LAYOUT_DIP,
  WALK_TRAVEL,
} from '../../content/stage.ts';
import { resolveAnim } from '../../shared/anim.ts';
import type { PayloadOf } from '../../shared/ipc.ts';
import { pingMain } from '../shared/ping.ts';
import { stageWindowApi } from '../shared/window-api.ts';
import { createActor, destroyActor, type Actor, type Pose } from './actor.ts';
import { snapDip, spriteTopLeft } from './anchor.ts';
import { needsMirror } from './facing.ts';
import { isOpaqueInFrame } from './hit-test.ts';
import { framePosition, isNewer, motionNext, toStageClock } from './motion.ts';
import { devStepMs, frameAt, nextFrameInMs, playFps } from './timing.ts';

type Payload = PayloadOf<'stage:characters'>;
type FrameState = PayloadOf<'stage:frame-state'>;

const bridge = stageWindowApi();
const api = bridge.stage;
/** The stage clock: monotonic, so a wall-clock change never moves an animation (`motion.ts`). */
const clock = (): number => performance.now();

// Subscribe before any await: main pushes on did-finish-load, which can fire while Pixi initialises.
let latest: Payload = { entries: [], fx: null, animCycle: false };
let onPayload = (): void => undefined;
/** The newest frame-state with its start converted once, at receipt, to the stage clock. */
let frame: { readonly state: FrameState; readonly start: number } | undefined;
let onFrame = (): void => undefined;
const teardown: (() => void)[] = [
  api.onCharacters((payload) => {
    latest = payload;
    onPayload();
  }),
  api.onFrameState((state) => {
    if (!isNewer(state.seq, frame?.state.seq)) return; // late or out of order
    frame = { state, start: toStageClock(state.sinceMs, Date.now(), clock()) };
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
  document.body.appendChild(app.canvas);
  app.ticker.maxFPS = DRAG_FPS;

  let actors: Actor[] = [];
  let builtFor = '';
  let renderQueued = false;
  let dragging = false;
  /** Last click-through report: the cursor is over an opaque pixel of a shown actor. */
  let overOpaque = false;
  /** Renders once on demand; while the ticker runs it renders every tick itself. */
  const render = (): void => {
    if (app.ticker.started || renderQueued) return;
    renderQueued = true;
    queueMicrotask(() => {
      renderQueued = false;
      app.render();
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

  /** Puts the sprite (and the dev label) where the pivot and the shown animation's anchor say. */
  const place = (actor: Actor, anim: string): void => {
    const anchor = actor.entry.animations[anim]?.anchor ?? actor.entry.anchor;
    const { w, h } = actor.entry.frameSize;
    const dip = pixelDip(actor);
    actor.sprite.scale.set(dip);
    const at = spriteTopLeft({
      pivotX: actor.pivot.x,
      pivotY: actor.pivot.y,
      anchorX: anchor.x,
      anchorY: anchor.y,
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

  /** Shows `actor.pose` at `now` (frame, mirror, pivot) and sleeps until the next frame or stride. */
  const refresh = (actor: Actor, now = clock()): void => {
    clearTimeout(actor.frameTimer);
    actor.frameTimer = undefined;
    const pose = actor.pose;
    if (!pose || !actor.sprite.visible) {
      actor.continuous = false;
      syncTicker();
      return;
    }
    // Main resolves fallbacks already; resolving again never crashes on a name this pack lacks (rules/render.md).
    const name = resolveAnim(pose.anim, actor.entry);
    const anim = name === undefined ? undefined : actor.entry.animations[name];
    if (name === undefined || !anim) return;
    const fps = playFps(name, anim.fps, STAGE_FPS);
    const elapsed = now - pose.start;
    const index = frameAt(anim, fps, elapsed, pose.playback);
    actor.mirrored = needsMirror(anim.facing, pose.facing);
    const texture = (actor.mirrored ? actor.mirroredTextures : actor.textures).get(name)?.[index];
    if (texture) actor.sprite.texture = texture;
    const { w, h } = actor.entry.frameSize;
    actor.rect = { x: anim.origin.x + index * w, y: anim.origin.y, w, h, mirrored: actor.mirrored };
    if (!actor.held) actor.pivot = framePosition({ motion: pose.motion, sinceMs: pose.start }, WALK_TRAVEL.fps, now);
    place(actor, name);
    render();

    const moves = motionNext(pose.motion, WALK_TRAVEL.fps, elapsed);
    actor.continuous = moves.kind === 'continuous';
    syncTicker();
    const nextFrame = nextFrameInMs(anim, fps, elapsed);
    const nextStep = moves.kind === 'step' ? moves.inMs : null;
    const delays = [nextFrame, nextStep].filter((ms): ms is number => ms !== null);
    // A flight is drawn by the ticker; a held still pose wakes nothing (idle CPU, ADR 007).
    if (actor.continuous || delays.length === 0) return;
    actor.frameTimer = setTimeout(
      () => {
        refresh(actor);
      },
      Math.max(1, Math.ceil(Math.min(...delays))),
    );
  };

  const showActor = (actor: Actor, shown: boolean): void => {
    actor.sprite.visible = shown;
    if (actor.label) actor.label.visible = shown;
    if (!shown) render();
    refresh(actor);
  };

  /** The frame-state for the active actor (product mode); entries it does not name keep their pose. */
  const applyFrame = (): void => {
    if (!frame || latest.animCycle) return;
    const { state, start } = frame;
    const actor = actors.find((a) => a.id === state.key);
    if (!actor) return; // not built yet (applied after the build) or a switch target (M1-30)
    actor.pose = { anim: state.anim, facing: state.facing, playback: state.playback, motion: state.motion, start };
    actor.held = actor.held && dragging; // a drop holds the pivot until main's answer to it
    if (!state.visible && overOpaque) {
      overOpaque = false;
      api.reportHit(false);
    }
    showActor(actor, state.visible);
  };
  onFrame = applyFrame;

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

  let building = Promise.resolve();
  const apply = (): void => {
    building = building.then(async () => {
      app.renderer.resolution = window.devicePixelRatio;
      const payload = latest;
      // Only the characters on stage now; a switch target (`incoming`) is built by M1-30.
      const entries = payload.entries.filter((e) => e.slot === 'active');
      const signature = entries.map((e) => `${e.key}|${e.atlasUrl}`).join(';');
      // Rebuild only when the set of packs changes: a failed atlas is not retried on every nudge or display event.
      // No fallback art: a failed entry is just not drawn (logged), the others still are.
      if (signature !== builtFor) {
        destroyActors();
        const settled = await Promise.allSettled(entries.map(createActor));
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

  // Click-through: report only changes of "over an opaque pixel of any character" (main toggles ignore).
  const actorAt = (x: number, y: number): Actor | undefined =>
    [...actors]
      .reverse()
      .find((a) => a.sprite.visible && isOpaqueInFrame(a.mask, a.rect, a.sprite.x, a.sprite.y, pixelDip(a), x, y));
  const hitAt = (x: number, y: number): void => {
    const now = actorAt(x, y) !== undefined;
    if (now === overOpaque) return;
    overOpaque = now;
    api.reportHit(now);
  };

  // Drag 1:1 with the pointer (the pointer owns the foot pivot); a press without travel is a click.
  let drag:
    | { actor: Actor; pointerId: number; dx: number; dy: number; startX: number; startY: number; moved: boolean }
    | undefined;
  const onMouseMove = (event: MouseEvent): void => {
    if (!drag) hitAt(event.clientX, event.clientY);
  };
  const onMouseLeave = (): void => {
    if (!drag && overOpaque) {
      overOpaque = false;
      api.reportHit(false);
    }
  };
  const onPointerDown = (event: PointerEvent): void => {
    const actor = event.button === 0 ? actorAt(event.clientX, event.clientY) : undefined;
    if (!actor) return;
    app.canvas.setPointerCapture(event.pointerId);
    drag = {
      actor,
      pointerId: event.pointerId,
      dx: event.clientX - actor.pivot.x,
      dy: event.clientY - actor.pivot.y,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (drag?.pointerId !== event.pointerId) return;
    if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= CLICK_SLOP_DIP) {
      drag.moved = true;
      drag.actor.held = true;
      dragging = true;
      api.sendInput({ kind: 'drag-start' });
      syncTicker();
    }
    if (drag.moved) {
      const { actor } = drag;
      actor.pivot = { x: event.clientX - drag.dx, y: event.clientY - drag.dy };
      refresh(actor);
    }
  };
  const endDrag = (event: PointerEvent): void => {
    if (drag?.pointerId !== event.pointerId) return;
    const wasDrag = drag.moved;
    const released = drag.actor;
    drag = undefined;
    dragging = false;
    if (app.canvas.hasPointerCapture(event.pointerId)) app.canvas.releasePointerCapture(event.pointerId);
    if (wasDrag) {
      syncTicker();
      // Release point = the foot pivot where the sprite was dropped; fling velocity arrives with M1-28. The actor
      // stays held there until main's next frame-state (the fall or landing from this point).
      api.sendInput({ kind: 'drag-end', x: released.pivot.x, y: released.pivot.y, vx: 0, vy: 0 });
      if (latest.animCycle && released.pose) {
        // No core in the dev cycle: the actor stays where it was dropped.
        released.pose = { ...released.pose, motion: { kind: 'still', ...released.pivot } };
        released.held = false;
      }
    } else {
      api.sendInput({ kind: 'click' });
    }
    overOpaque = !overOpaque; // force a fresh report for where the cursor is now
    hitAt(event.clientX, event.clientY);
  };
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseleave', onMouseLeave);
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);

  teardown.push(() => {
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseleave', onMouseLeave);
    window.removeEventListener('pointerdown', onPointerDown);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    observer.disconnect();
    app.ticker.remove(onTick);
    destroyActors();
    app.destroy();
  });

  apply();
  console.info(`[stage] main: ${await pingMain(bridge)}`);
}

// Every subscription and listener above is undone when the page module is replaced (HMR) or unloaded.
const dispose = (): void => {
  for (const undo of teardown.splice(0)) undo();
};
import.meta.hot?.dispose(dispose);
window.addEventListener('pagehide', dispose, { once: true });

void start();
