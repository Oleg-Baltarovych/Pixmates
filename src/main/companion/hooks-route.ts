// `POST /hook/<event>` (ADR 018 §2): one route per Claude Code hook event; the lifecycle events spend one
// `HOOK_LIFECYCLE_RATE` bucket and the chattier activity events another (`HOOK_ACTIVITY_RATE`). A body
// within `HOOK_BODY_MAX` is decoded and parsed with that event's schema (`parseHook`; a refused body produces nothing);
// an oversize body was drained unread by the listener and produces the event without fields (`bareHook`). What the
// route produces goes to `onHook`: M4-10 maps the session to a slot and hands the signal to the stage.
import { HOOK_ACTIVITY_RATE, HOOK_BODY_MAX, HOOK_DRAIN_MAX, HOOK_LIFECYCLE_RATE } from '../../content/dev.ts';
import {
  bareHook,
  HOOK_EVENTS,
  type HookEvent,
  type HookFields,
  type HookFieldsOf,
  parseHook,
} from '../../shared/hooks.ts';
import type { TokenVia } from '../../shared/claude-code.ts';
import { rateBucket } from './guard.ts';
import type { HookBody, HookRoute } from './server.ts';

/** Receives what one served hook call produced (never the body text) and the credential that sent it. */
export type HookSink = (fields: HookFields, via: TokenVia) => void;

/**
 * One event's fields as the `HookFields` union. TS cannot narrow a generic `E` into the distributed union, though every
 * `HookFieldsOf<E>` is one of its members by construction.
 */
const asFields = <E extends HookEvent>(fields: HookFieldsOf<E>): HookFields => fields as HookFields;

/** Strict UTF-8: a malformed body is refused, not patched with U+FFFD. */
const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** The JSON value of a body, or undefined when it is not UTF-8 JSON (refused by `parseHook`). */
function jsonOf(bytes: Uint8Array): unknown {
  try {
    const value: unknown = JSON.parse(UTF8.decode(bytes));
    return value;
  } catch {
    return undefined;
  }
}

function routeOf(event: HookEvent, rate: HookRoute['rate'], onHook: HookSink): HookRoute {
  return {
    kind: 'hook',
    path: `/hook/${event}`,
    method: 'POST',
    bodyMax: HOOK_BODY_MAX,
    drainMax: HOOK_DRAIN_MAX,
    rate,
    receive(body: HookBody, via: TokenVia) {
      if (body.kind === 'oversize') {
        onHook(asFields(bareHook(event)), via);
        return;
      }
      const fields = parseHook(event, jsonOf(body.bytes));
      if (fields !== null) onHook(asFields(fields), via);
    },
  };
}

/**
 * Which bucket each event spends (M4-09 security review m4): a flood of subagent or tool-failure hooks never drops a
 * turn's `Stop` or a `PermissionRequest`. Exhaustive, so a new event must pick one.
 */
const BUCKET_OF = {
  'session-start': 'lifecycle',
  'permission-request': 'lifecycle',
  notification: 'lifecycle',
  stop: 'lifecycle',
  'stop-failure': 'lifecycle',
  'session-end': 'lifecycle',
  'post-tool-use-failure': 'activity',
  'subagent-start': 'activity',
  'subagent-stop': 'activity',
} as const satisfies Record<HookEvent, 'lifecycle' | 'activity'>;

/** The 9 hook routes; each set of events shares one rate bucket (new buckets per call). */
export function createHookRoutes(onHook: HookSink): readonly HookRoute[] {
  const buckets = { lifecycle: rateBucket(HOOK_LIFECYCLE_RATE), activity: rateBucket(HOOK_ACTIVITY_RATE) };
  return HOOK_EVENTS.map((event) => routeOf(event, buckets[BUCKET_OF[event]], onHook));
}
