// Claude Code configuration snippets for the dev companion (ADR 018 §5, plan M4 Design → Shared, M4-07). Pure: main
// builds the real snippets for the clipboard («Copy», the token never crosses IPC); the settings page shows them built
// with `maskToken`. Formats checked against code.claude.com/docs/en/hooks and /mcp (2026-12-06, Claude Code 2.1.331):
// - hooks: `~/.claude/settings.json` `hooks → <Event> → [{matcher?, hooks: [handler]}]`; an `http` handler is
//   `{type: 'http', url, headers, timeout}` (`timeout` in seconds). The matcher is optional and an omitted one matches
//   every occurrence; `Stop` has no matcher support (one would be ignored). We want every occurrence of the 8 events
//   (`SNIPPET_HOOK_EVENTS`: `SessionStart` runs no `http` hook, M4-25 finding 7), so no group carries a matcher. No `onFailure` (default `continue`: Pixmates never blocks Claude Code).
// - MCP: `claude mcp add --transport http <name> <url> --scope user --header "Authorization: Bearer <token>"`.
// The user merges the hooks block into their own settings; Pixmates never edits Claude Code's files.
import { HOOK_TIMEOUT_S } from '../content/dev.ts';
import { HOOK_EVENT_NAMES, SNIPPET_HOOK_EVENTS, type SnippetHookEvent } from './hooks.ts';

/** The MCP server name the `claude mcp add` line registers. */
export const MCP_SERVER_NAME = 'pixmates';

/** What the settings page shows instead of the token (no character of the token in it). */
export const TOKEN_MASK = '••••••••';

/**
 * Shortest piece of a token `maskTokens` masks, and shortest base64url run after `Bearer` / `Authorization:` it masks
 * with no token known: 24 base64url characters are 144 bits, never a chance match.
 */
export const TOKEN_PIECE_MIN = 24;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');

/** The token's characters from `from` on, each optional after the first, whitespace allowed between them. */
const continuation = (chars: readonly string[], from: number): string =>
  chars.slice(from).reduceRight((rest, ch) => (rest === '' ? ch : `${ch}(?:\\s*${rest})?`), '');

/** Last regexes built, by token (one or two tokens per install: the live and the stored one). */
const pieceRegexes = new Map<string, RegExp>();
const PIECE_REGEX_CACHE_MAX = 4;

/**
 * Any run of ≥ `TOKEN_PIECE_MIN` consecutive characters of `token` (the whole token when shorter), whitespace allowed
 * between them (a terminal wraps a long line with LF and padding). One alternative per start, each extended greedily
 * to the right; the leftmost start wins, so a match is the whole contiguous piece.
 */
function pieceRegex(token: string): RegExp {
  const cached = pieceRegexes.get(token);
  if (cached !== undefined) return cached;
  const chars = Array.from(token, escapeRegExp);
  const min = Math.min(TOKEN_PIECE_MIN, chars.length);
  const starts = Array.from({ length: chars.length - min + 1 }, (_, i) => {
    const head = chars.slice(i, i + min).join('\\s*');
    const tail = i + min < chars.length ? `(?:\\s*${continuation(chars, i + min)})?` : '';
    return head + tail;
  });
  const regex = new RegExp(starts.join('|'), 'g');
  if (pieceRegexes.size >= PIECE_REGEX_CACHE_MAX) pieceRegexes.clear();
  pieceRegexes.set(token, regex);
  return regex;
}

/**
 * A base64url run after `Bearer` or `Authorization:` (any case, JSON or header form), joined across line breaks (a
 * wrapped terminal line), never across plain spaces (prose after a short word stays).
 */
const AFTER_AUTH =
  /\b(authorization["']?\s*[:=]\s*["']?\s*(?:bearer\b\s*)?|bearer\b\s*)([A-Za-z0-9_-]+(?:[^\S\n]*\n\s*[A-Za-z0-9_-]+)*)/giu;

/**
 * `text` with every piece of each non-empty token (`pieceRegex`: whole, wrapped or a partial copy) and every base64url
 * run of ≥ `TOKEN_PIECE_MIN` after `Bearer` / `Authorization:` replaced by `TOKEN_MASK` (M4-18, M4-24: untrusted text
 * must not carry the dev token into a prompt). Callers pass normalized text (`normalizeUntrusted`): a token split by
 * invisible characters or written in fullwidth is rebuilt there. Empty tokens are skipped (they would match
 * everywhere); with no token the `Bearer` rule still applies.
 */
export function maskTokens(text: string, tokens: readonly string[]): string {
  const known = tokens.reduce(
    (masked, token) => (token.length === 0 ? masked : masked.replace(pieceRegex(token), TOKEN_MASK)),
    text,
  );
  return known.replace(AFTER_AUTH, (whole, prefix: string, run: string) =>
    run.replace(/\s/g, '').length >= TOKEN_PIECE_MIN ? prefix + TOKEN_MASK : whole,
  );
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

// `headers` before `url` (M4-24 B2): the long url wraps in the settings code block, so the masked Authorization line
// would sit below its fold; JSON key order means nothing to Claude Code.
interface HttpHook {
  readonly type: 'http';
  readonly headers: { readonly Authorization: string };
  readonly url: string;
  readonly timeout: number;
}

/** The Claude Code event names the snippet registers (`SNIPPET_HOOK_EVENTS`: no `SessionStart`). */
type SnippetEventName = (typeof HOOK_EVENT_NAMES)[SnippetHookEvent];

/** The `hooks` object for `~/.claude/settings.json`, one `http` handler per `SNIPPET_HOOK_EVENTS` event. */
export function hooksConfig(input: SnippetInput): {
  readonly hooks: Readonly<Record<SnippetEventName, readonly [{ readonly hooks: readonly [HttpHook] }]>>;
} {
  const { port, token } = checked(input);
  const entries = SNIPPET_HOOK_EVENTS.map((event) => {
    const handler: HttpHook = {
      type: 'http',
      headers: { Authorization: bearer(token) },
      url: `${origin(port)}/hook/${event}`,
      timeout: HOOK_TIMEOUT_S,
    };
    return [HOOK_EVENT_NAMES[event], [{ hooks: [handler] }]] as const;
  });
  // `SNIPPET_HOOK_EVENTS` lists every snippet event once, so the entries are the whole record.
  const hooks = Object.fromEntries(entries) as Record<
    SnippetEventName,
    readonly [{ readonly hooks: readonly [HttpHook] }]
  >;
  return { hooks };
}

/** The hooks block as the user pastes it (two-space JSON, LF, events in `SNIPPET_HOOK_EVENTS` order). */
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
