// Hook call → core dev signal (ADR 018 §2, plan M4-10). Two parts:
// - `agentKindOf`: which `AgentKind` a hook event means, or null (ignored). The table:
//   SessionStart → session-start · PermissionRequest → needs-you · Notification → needs-you for the types where
//   Claude Code waits on the user (`NEEDS_YOU_NOTIFICATIONS`), every other type ignored · Stop → done ·
//   StopFailure → failed · PostToolUseFailure → failed unless `is_interrupt` (the user's own Esc is no failure; every
//   other tool failure counts: the `agent.failed` per-slot cooldown keeps a burst of retries to one reaction) ·
//   SubagentStart / SubagentStop → helpers-start / helpers-stop · SessionEnd → session-end.
// - `createSessionSlots`: `session_id` → an opaque slot id (`s1`, `s2`, … a counter, never derived from the id), held
//   only in this in-memory `Map` (a `Map`, never a plain object: `__proto__` is a valid session id, M4-07). Bounded at
//   `DEV_SLOTS_MAX` least-recently-seen first, an entry unseen for `DEV_SLOT_TTL_MS` (or stamped after `now`: clock
//   stepped back) pruned, `session-end` forgets its session after the signal. A forgotten session that comes back gets
//   a new slot (the core then knows nothing of it either). A bare call (body over `HOOK_BODY_MAX`, no session) goes to
//   the one shared `BARE_SLOT`, so its reactions cool down together and never touch a real session's slot. New slots
//   are minted at most at `DEV_SLOT_MINT_RATE`: past it a new session id goes to `BARE_SLOT` unmapped (a caller rotating
//   session ids gets no fresh cooldown memory per call; the core's per-row `globalFloorMs` caps reactions on top).
// Nothing here logs; the session id is never stored beyond the map, never written to disk.
import { DEV_SLOT_MINT_RATE, DEV_SLOT_TTL_MS, DEV_SLOTS_MAX } from '../../content/dev.ts';
import type { AgentKind, DevSignal, SlotId } from '../../core/dev/signals.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import type { HookFields, NotificationType } from '../../shared/hooks.ts';
import { rateBucket } from './guard.ts';
import type { HookSink } from './hooks-route.ts';

/** Notification types that mean Claude Code is waiting on the user (M4-00 enum); the rest are ignored. */
export const NEEDS_YOU_NOTIFICATIONS: ReadonlySet<NotificationType> = new Set<NotificationType>([
  'permission_prompt',
  'idle_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** The slot every call without a session (a bare, oversize body) shares; never a counter id (`s<n>`). */
export const BARE_SLOT: SlotId = 'bare';

/** The agent signal kind a hook call means; null = ignored (no signal, no slot touched). */
export function agentKindOf(fields: HookFields): AgentKind | null {
  switch (fields.event) {
    case 'session-start':
      return 'session-start';
    case 'permission-request':
      return 'needs-you';
    case 'notification':
      return NEEDS_YOU_NOTIFICATIONS.has(fields.notificationType) ? 'needs-you' : null;
    case 'stop':
      return 'done';
    case 'stop-failure':
      return 'failed';
    case 'post-tool-use-failure':
      return fields.interrupt ? null : 'failed';
    case 'subagent-start':
      return 'helpers-start';
    case 'subagent-stop':
      return 'helpers-stop';
    case 'session-end':
      return 'session-end';
  }
}

export interface SessionSlots {
  /**
   * The slot of `session` at `now` (minted on first sight, `BARE_SLOT` unmapped past `DEV_SLOT_MINT_RATE`); `end`
   * forgets the session after answering.
   */
  slotOf(session: string, now: number, end: boolean): SlotId;
  /** How many sessions are mapped now (tests). */
  readonly size: number;
}

export function createSessionSlots(): SessionSlots {
  const slots = new Map<string, { readonly slot: SlotId; readonly seenAt: number }>();
  const mints = rateBucket(DEV_SLOT_MINT_RATE);
  let minted = 0;
  const prune = (now: number): void => {
    for (const [session, entry] of slots)
      if (entry.seenAt > now || now - entry.seenAt >= DEV_SLOT_TTL_MS) slots.delete(session);
  };
  return {
    slotOf(session, now, end) {
      prune(now);
      const known = slots.get(session);
      if (known === undefined && !mints.take(now)) return BARE_SLOT;
      slots.delete(session);
      const slot = known?.slot ?? `s${String((minted += 1))}`;
      if (end) return slot;
      // Map order = insertion order: re-inserting moves the session to the back, the front is the least recent.
      slots.set(session, { slot, seenAt: now });
      for (const oldest of slots.keys()) {
        if (slots.size <= DEV_SLOTS_MAX) break;
        slots.delete(oldest);
      }
      return slot;
    },
    get size() {
      return slots.size;
    },
  };
}

/** The hooks route's sink: maps each call to its agent signal and slot, then hands the signal on (the stage). */
export function createHookSink({
  now,
  onSignal,
}: {
  readonly now: () => number;
  /** The signal and the credential its call used (`via`, status only). */
  readonly onSignal: (signal: DevSignal, via: TokenVia) => void;
}): HookSink {
  const slots = createSessionSlots();
  return (fields, via) => {
    const kind = agentKindOf(fields);
    if (kind === null) return;
    const slot = fields.session === null ? BARE_SLOT : slots.slotOf(fields.session, now(), kind === 'session-end');
    onSignal({ source: 'agent', kind, slot }, via);
  };
}
