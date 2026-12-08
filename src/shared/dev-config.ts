// Claude Code configuration snippets for the dev companion (ADR 018 §5, plan M4 Design → Shared, M4-07). Pure: main
// builds the real snippets for the clipboard («Copy», the token never crosses IPC); the settings page shows them built
// with `maskToken`. Formats checked against code.claude.com/docs/en/hooks and /mcp (2026-12-06, Claude Code 2.1.331):
// - hooks: `~/.claude/settings.json` `hooks → <Event> → [{matcher?, hooks: [handler]}]`; an `http` handler is
//   `{type: 'http', url, headers, timeout}` (`timeout` in seconds). The matcher is optional and an omitted one matches
//   every occurrence; `Stop` has no matcher support (one would be ignored). We want every occurrence of all 9 events,
//   so no group carries a matcher. No `onFailure` (default `continue`: Pixmates never blocks Claude Code).
// - MCP: `claude mcp add --transport http <name> <url> --scope user --header "Authorization: Bearer <token>"`.
// The user merges the hooks block into their own settings; Pixmates never edits Claude Code's files.
import { HOOK_TIMEOUT_S } from '../content/dev.ts';
import { HOOK_EVENT_NAMES, HOOK_EVENTS, type HookEventName } from './hooks.ts';

/** The MCP server name the `claude mcp add` line registers. */
export const MCP_SERVER_NAME = 'pixmates';

/** What the settings page shows instead of the token (no character of the token in it). */
export const TOKEN_MASK = '••••••••';

/**
 * `text` with every occurrence of each non-empty token replaced by `TOKEN_MASK` (M4-18: «explain the copied text» must
 * not carry the dev token into a prompt). Exact matches only; empty strings are skipped (they would match everywhere).
 */
export function maskTokens(text: string, tokens: readonly string[]): string {
  return tokens.reduce((masked, token) => (token.length === 0 ? masked : masked.replaceAll(token, TOKEN_MASK)), text);
}

/** The listener's port and the dev token (base64url, `secrets.json` `devToken`) or `TOKEN_MASK`. */
export interface SnippetInput {
  readonly port: number;
  readonly token: string;
}

const PORT_MAX = 0xffff;
/** base64url: nothing that could end the JSON string, the header value or the command line's double quotes. */
const TOKEN_CHARSET = /^[A-Za-z0-9_-]+$/;

/** The token as the settings page shows it: `TOKEN_MASK`, or null when there is none yet (null or ''). */
export function maskToken(token: string | null): typeof TOKEN_MASK | null {
  return token === null || token.length === 0 ? null : TOKEN_MASK;
}

/**
 * Refuses a port outside 1…65535 or a token that is neither base64url nor the mask (a programming error). A missing
 * token is not an error: callers go through `devSnippets`, which answers `no-token` before this runs.
 */
function checked({ port, token }: SnippetInput): SnippetInput {
  if (!Number.isInteger(port) || port < 1 || port > PORT_MAX) throw new RangeError('snippet port out of range');
  if (token !== TOKEN_MASK && !TOKEN_CHARSET.test(token)) throw new RangeError('snippet token is not base64url');
  return { port, token };
}

const origin = (port: number): string => `http://127.0.0.1:${String(port)}`;
const bearer = (token: string): string => `Bearer ${token}`;

interface HttpHook {
  readonly type: 'http';
  readonly url: string;
  readonly headers: { readonly Authorization: string };
  readonly timeout: number;
}

/** The `hooks` object for `~/.claude/settings.json`, one `http` handler per event. */
export function hooksConfig(input: SnippetInput): {
  readonly hooks: Readonly<Record<HookEventName, readonly [{ readonly hooks: readonly [HttpHook] }]>>;
} {
  const { port, token } = checked(input);
  const entries = HOOK_EVENTS.map((event) => {
    const handler: HttpHook = {
      type: 'http',
      url: `${origin(port)}/hook/${event}`,
      headers: { Authorization: bearer(token) },
      timeout: HOOK_TIMEOUT_S,
    };
    return [HOOK_EVENT_NAMES[event], [{ hooks: [handler] }]] as const;
  });
  // `HOOK_EVENTS` lists every event once, so the entries are the whole record.
  const hooks = Object.fromEntries(entries) as Record<
    HookEventName,
    readonly [{ readonly hooks: readonly [HttpHook] }]
  >;
  return { hooks };
}

/** The hooks block as the user pastes it (two-space JSON, LF, events in `HOOK_EVENTS` order). */
export function hooksSnippet(input: SnippetInput): string {
  return JSON.stringify(hooksConfig(input), null, 2);
}

/** The one-line `claude mcp add` command (user scope). */
export function mcpAddLine(input: SnippetInput): string {
  const { port, token } = checked(input);
  return (
    `claude mcp add --transport http ${MCP_SERVER_NAME} ${origin(port)}/mcp --scope user ` +
    `--header "Authorization: ${bearer(token)}"`
  );
}

/** Both snippets, or `no-token` while the dev token does not exist yet (the settings page shows a hint instead). */
export type DevSnippets =
  { readonly kind: 'no-token' } | { readonly kind: 'ready'; readonly hooks: string; readonly mcpAdd: string };

/**
 * The snippets for `port` and `token` (real for «Copy», `maskToken`'s for the page). No token (null or '') →
 * `no-token`, never a throw: this runs on an IPC handler path (M4-07 security review). A bad port still throws.
 */
export function devSnippets(port: number, token: string | null): DevSnippets {
  if (token === null || token.length === 0) return { kind: 'no-token' };
  return { kind: 'ready', hooks: hooksSnippet({ port, token }), mcpAdd: mcpAddLine({ port, token }) };
}
