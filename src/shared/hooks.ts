// Claude Code HTTP hook payloads (ADR 018 §2, plan M4 Design → Shared, M4-07). One `POST /hook/<event>` path per event;
// the body is parsed with that event's zod schema into `HookFields`, keeping only:
// - the event kind (from the path; the body's `hook_event_name` must name the same event, or the body is refused);
// - `session_id` (main maps it to an in-memory slot and drops it; never stored or logged);
// - `StopFailure.error`, `Notification.notification_type`: closed enums, an unknown value → `other`;
// - `PostToolUseFailure.is_interrupt`;
// - `tool_name` (`PermissionRequest`, `PostToolUseFailure`) and `agent_type` (`SubagentStart` / `SubagentStop`).
// Every other field (`cwd`, `transcript_path`, messages, `tool_input`, error text, …) is never read: the schemas
// strip unknown keys (Claude Code adds fields between versions, M4-00), so the output is a fresh object built from the
// kept fields only. Rules for the kept fields:
// - a wrong JSON type (a number for `tool_name`, a string for `is_interrupt`, a non-object body) refuses the body:
//   it is not a Claude Code payload;
// - a missing or `null` optional field is its neutral value (`other`, `null`, `false`);
// - a `tool_name` / `agent_type` string that is empty, longer than `HOOK_NAME_MAX` or outside `[A-Za-z0-9_:.-]`
//   becomes `null` (the event still counts; the name is dropped, never cut, so no partial text slips through);
// - `session_id` must be a string of 1…`HOOK_SESSION_ID_MAX` characters, or the body is refused.
// A body over `HOOK_BODY_MAX` is never parsed: main produces `bareHook(event)` (ADR 018 §2, «the event without fields»).
// Pure and Electron-free.
import { z } from 'zod';
import { HOOK_NAME_MAX, HOOK_SESSION_ID_MAX } from '../content/dev.ts';

/** The hook paths (`/hook/<event>`) the server serves, kebab-case. */
export const HOOK_EVENTS = [
  'session-start',
  'permission-request',
  'notification',
  'stop',
  'stop-failure',
  'post-tool-use-failure',
  'subagent-start',
  'subagent-stop',
  'session-end',
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * The events the hooks snippet registers, in its order: every route but `session-start`. Claude Code runs only
 * `command` / `mcp_tool` hooks on `SessionStart` (code.claude.com/docs/en/hooks), so an http one never fires; the core
 * greets a session on its first hook instead (M4-25 finding 7). The route stays served (204) for older snippets.
 */
export const SNIPPET_HOOK_EVENTS = HOOK_EVENTS.filter(
  (event): event is Exclude<HookEvent, 'session-start'> => event !== 'session-start',
);
export type SnippetHookEvent = (typeof SNIPPET_HOOK_EVENTS)[number];

/** Path event ↔ Claude Code's `hook_event_name` (the `hooks` key in `settings.json`). */
export const HOOK_EVENT_NAMES = {
  'session-start': 'SessionStart',
  'permission-request': 'PermissionRequest',
  notification: 'Notification',
  stop: 'Stop',
  'stop-failure': 'StopFailure',
  'post-tool-use-failure': 'PostToolUseFailure',
  'subagent-start': 'SubagentStart',
  'subagent-stop': 'SubagentStop',
  'session-end': 'SessionEnd',
} as const satisfies Record<HookEvent, string>;
export type HookEventName = (typeof HOOK_EVENT_NAMES)[HookEvent];

/** The event of a `/hook/<segment>` path; null for any other segment (`constructor`, `__proto__` included). */
export function hookEventOfPath(segment: string): HookEvent | null {
  return HOOK_EVENTS.find((event) => event === segment) ?? null;
}

/** `StopFailure.error` as Claude Code 2.1.331 documents it (M4-00), plus `other` for a value added later. */
export const STOP_FAILURE_ERRORS = [
  'rate_limit',
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'billing_error',
  'invalid_request',
  'model_not_found',
  'server_error',
  'max_output_tokens',
  'cloud_credential_error',
  'unknown',
  'other',
] as const;
export type StopFailureError = (typeof STOP_FAILURE_ERRORS)[number];

/** `Notification.notification_type` as Claude Code 2.1.331 documents it (M4-00), plus `other`. */
export const NOTIFICATION_TYPES = [
  'permission_prompt',
  'idle_prompt',
  'auth_success',
  'auth_storage_failure',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'elicitation_complete',
  'elicitation_response',
  'agent_needs_input',
  'agent_completed',
  'quota_auto_resume_fired',
  'quota_auto_resume_stale',
  'quota_auto_resume_disabled',
  'plugin_notification',
  'other',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** Each event's kept fields beyond `event` and `session`. */
interface HookEventFields {
  readonly 'session-start': NoFields;
  readonly 'permission-request': { readonly toolName: string | null };
  readonly notification: { readonly notificationType: NotificationType };
  readonly stop: NoFields;
  readonly 'stop-failure': { readonly error: StopFailureError };
  readonly 'post-tool-use-failure': { readonly toolName: string | null; readonly interrupt: boolean };
  readonly 'subagent-start': { readonly agentType: string | null };
  readonly 'subagent-stop': { readonly agentType: string | null };
  readonly 'session-end': NoFields;
}
/** No kept fields beyond `event` and `session`. */
type NoFields = object;

/** What main keeps of one `E` hook call. `session` is null only for `bareHook` (a body too large to parse). */
export type HookFieldsOf<E extends HookEvent> = {
  readonly event: E;
  readonly session: string | null;
} & HookEventFields[E];
/** What main keeps of one hook call, by event. */
export type HookFields = { [E in HookEvent]: HookFieldsOf<E> }[HookEvent];

/** A kept name: `[A-Za-z0-9_:.-]`, 1…`HOOK_NAME_MAX` (the length is checked before the pattern runs). */
const NAME_CHARSET = /^[A-Za-z0-9_:.-]+$/;
const keptName = (value: string | null | undefined): string | null =>
  value !== null && value !== undefined && value.length <= HOOK_NAME_MAX && NAME_CHARSET.test(value) ? value : null;
const name = z.string().nullish().transform(keptName);

/** A closed enum: an unknown, missing or `null` value → `other`; a non-string refuses the body. */
const openEnum = <const T extends readonly [string, ...string[]]>(values: T) =>
  z
    .string()
    .nullish()
    .transform((value): T[number] => values.find((v) => v === value) ?? 'other');

const session = z.string().min(1).max(HOOK_SESSION_ID_MAX);

/** The common part every payload must carry: its own event name and the session id. */
const base = <E extends HookEvent>(event: E) => ({
  hook_event_name: z.literal(HOOK_EVENT_NAMES[event]),
  session_id: session,
});

/** One schema per path event; each maps the payload to that event's `HookFields`, nothing else. */
const SCHEMAS: { readonly [E in HookEvent]: z.ZodType<HookFieldsOf<E>> } = {
  'session-start': z
    .object(base('session-start'))
    .transform((p): HookFieldsOf<'session-start'> => ({ event: 'session-start', session: p.session_id })),
  'permission-request': z
    .object({ ...base('permission-request'), tool_name: name })
    .transform((p): HookFieldsOf<'permission-request'> => ({
      event: 'permission-request',
      session: p.session_id,
      toolName: p.tool_name,
    })),
  notification: z
    .object({ ...base('notification'), notification_type: openEnum(NOTIFICATION_TYPES) })
    .transform((p): HookFieldsOf<'notification'> => ({
      event: 'notification',
      session: p.session_id,
      notificationType: p.notification_type,
    })),
  stop: z.object(base('stop')).transform((p): HookFieldsOf<'stop'> => ({ event: 'stop', session: p.session_id })),
  'stop-failure': z
    .object({ ...base('stop-failure'), error: openEnum(STOP_FAILURE_ERRORS) })
    .transform((p): HookFieldsOf<'stop-failure'> => ({ event: 'stop-failure', session: p.session_id, error: p.error })),
  'post-tool-use-failure': z
    .object({
      ...base('post-tool-use-failure'),
      tool_name: name,
      is_interrupt: z
        .boolean()
        .nullish()
        .transform((v) => v === true),
    })
    .transform((p): HookFieldsOf<'post-tool-use-failure'> => ({
      event: 'post-tool-use-failure',
      session: p.session_id,
      toolName: p.tool_name,
      interrupt: p.is_interrupt,
    })),
  'subagent-start': z
    .object({ ...base('subagent-start'), agent_type: name })
    .transform((p): HookFieldsOf<'subagent-start'> => ({
      event: 'subagent-start',
      session: p.session_id,
      agentType: p.agent_type,
    })),
  'subagent-stop': z
    .object({ ...base('subagent-stop'), agent_type: name })
    .transform((p): HookFieldsOf<'subagent-stop'> => ({
      event: 'subagent-stop',
      session: p.session_id,
      agentType: p.agent_type,
    })),
  'session-end': z
    .object(base('session-end'))
    .transform((p): HookFieldsOf<'session-end'> => ({ event: 'session-end', session: p.session_id })),
};

/**
 * The kept fields of a hook body that arrived on `/hook/<event>`; null when the body is refused (not an object, its
 * `hook_event_name` is another event, no valid `session_id`, or a kept field of the wrong JSON type).
 */
export function parseHook<E extends HookEvent>(event: E, body: unknown): HookFieldsOf<E> | null {
  const parsed = SCHEMAS[event].safeParse(body);
  return parsed.success ? parsed.data : null;
}

/** The neutral kept fields: what `bareHook` reports for each event. */
const BARE: { readonly [E in HookEvent]: HookEventFields[E] } = {
  'session-start': {},
  'permission-request': { toolName: null },
  notification: { notificationType: 'other' },
  stop: {},
  'stop-failure': { error: 'other' },
  'post-tool-use-failure': { toolName: null, interrupt: false },
  'subagent-start': { agentType: null },
  'subagent-stop': { agentType: null },
  'session-end': {},
};

/** The event without fields: a body over `HOOK_BODY_MAX`, drained unread (ADR 018 §2). */
export function bareHook<E extends HookEvent>(event: E): HookFieldsOf<E> {
  return { event, session: null, ...BARE[event] };
}
