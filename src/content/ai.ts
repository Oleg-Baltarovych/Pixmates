// AI numbers (SPEC §6.3–6.5, plan M2 Design → Content, ADR 013 §3, ADR 017). Data only: the AI worker, main and the core
// read them, nothing is hard-coded there. Limits are in characters unless the name says otherwise. Starting values the
// owner tunes after the real session (M2-31); the two lifecycle timers are the ones D-41 names.

// --- Text limits (untrusted text is always cut to one of these before it reaches a prompt) ---
/** Clipboard text attached to the first message of an «explain this» turn: ≈ 1.3k tokens, room for a long stack trace. */
export const CLIPBOARD_MAX = 4_000;
/** A reply's `say`. Template lines stay ≤ 120 (bubble); an explained error needs a few short paragraphs. */
export const SAY_MAX = 1_200;
/** One message typed by the user. */
export const USER_MESSAGE_MAX = 2_000;
/** Any single untrusted data block in a prompt (`dataBlock`): clipboard, a process list, a memory fact set. */
export const UNTRUSTED_BLOCK_MAX = 4_000;
/** One built-in tool result (the top-10 processes with names fit with room to spare). */
export const TOOL_RESULT_MAX = 2_000;

// --- Built-in tools ---
/**
 * The model-callable built-in tools of M2 (SPEC §6.4, plan F7), in the order they are offered. All are read-only except
 * `remember_fact`, an in-app action that writes memory: it is never offered in a tainted turn (D-40, D-43,
 * `core/ai/turn.ts`). The clipboard is an attachment, not a tool (`get_clipboard_text` is only its trace name, D-39).
 */
export const BUILTIN_TOOLS = [
  'get_system_summary',
  'get_top_processes',
  'get_disk_usage',
  'get_network_status',
  'remember_fact',
] as const;
export type BuiltinToolId = (typeof BUILTIN_TOOLS)[number];

// --- A turn ---
/**
 * Whole-turn timeout, ms: generous for a local model's first token, short enough to end a hang. Built-in tool waits
 * count; time spent waiting for the user's approval of an MCP call does not (ADR 013: the clock pauses while a
 * confirmation is pending, the approval has its own expiry).
 */
export const TURN_TIMEOUT_MS = 60_000;
/** Tool-loop step cap (SPEC §6.4, ADR 013): 4 with built-in tools only, 6 once MCP tools are offered. */
export const STEP_CAP = { builtin: 4, mcp: 6 } as const;
/**
 * Conversation history kept in a prompt, in estimated tokens. Far below the Haiku 100k prompt tier (F9: tier 2 prices
 * are 5×). Every step of a turn re-sends the prefix and the history, so a full-history turn costs about
 * `(STABLE_PREFIX_TOKENS_EST + HISTORY_MAX_TOKENS) × steps`: 4 500 a step, 18 000 for a 4-step built-in turn, which
 * leaves ≥ 5 such turns in `DAILY_TOKEN_BUDGET` (a test models exactly this).
 */
export const HISTORY_MAX_TOKENS = 3_000;
/**
 * Estimated tokens of the stable prompt prefix (base rules + persona ≤ 225 + tool declarations + reply schema), re-sent
 * on every step. An estimate for the budget arithmetic only; M2-27 replaces it with the measured number.
 */
export const STABLE_PREFIX_TOKENS_EST = 1_500;
/** Stored conversations older than this many days are pruned on open (migration 002). */
export const HISTORY_KEEP_DAYS = 30;
/** Memory facts in a prompt: 3–7 (SPEC §6.5); `textMax` per fact (it is user-visible and editable text). */
export const MEMORY_FACTS = { min: 3, max: 7, textMax: 200 } as const;

// --- Budget (D-41) ---
/**
 * Tokens per local day, for every provider. Used up → template lines. The counter adds input + output tokens
 * (reasoning counted as output) and cache-read tokens at full weight: simple and conservative, a cached prefix still
 * counts in full. M2-27 measures the real numbers and the owner may relax this.
 */
export const DAILY_TOKEN_BUDGET = 100_000;
/** The measured cost per message replaces the preset hint once this many messages have been counted. */
export const MEASURED_HINT_MIN_MESSAGES = 20;

// --- Lifecycle (ADR 017, D-41) ---
/** The hidden chat window is destroyed after this: long enough for «one more question», short enough to free the page. */
export const CHAT_KEEP_HIDDEN_MS = 2 * 60_000;
/** The AI utility process ends after this without a turn and with no chat window (D-41; owner tunes). */
export const AI_UNLOAD_IDLE_MS = 10 * 60_000;
/** The worker restarts after a crash at most `max` times per `windowMs`; then the chat shows an error until reopened. */
export const AI_WORKER_RESTARTS = { max: 3, windowMs: 10 * 60_000 } as const;

// --- Sensing and streaming ---
/** Gap between the two process snapshots the top-CPU tool compares (ADR 016), ms. */
export const TOP_SAMPLE_MS = 1_000;
/** Main's gate on chat sends: on average `perMinute`, with `burst` back to back (a double Enter is not spam). */
export const CHAT_SEND_RATE = { burst: 3, perMinute: 12 } as const;
/** Streamed `emotion` / `delta` are coalesced to this many pushes a second (≈ 67 ms; the page batches per frame too). */
export const STREAM_COALESCE_HZ = 15;

// --- MCP limits (ADR 013 §3): only the policy tests read them in M2; the kill grace, approval TTL and MCP turn timeout have no number in the ADR yet (M-MCP); the client lands in M-MCP ---
export const MCP_LIMITS = {
  callsPerTurn: 8,
  callsPerServerPerMin: 30,
  toolsOffered: 20,
  serversConfigured: 8,
  serversRunning: 4,
  /** `mcp_<server>_<tool>` names are capped at this many characters. */
  toolNameMax: 64,
  /** A crashed server restarts with backoff at most `crashRestartsMax` times per `crashRestartWindowMs`, then stays off. */
  crashRestartsMax: 3,
  crashRestartWindowMs: 10 * 60_000,
  /** RSS is sampled this often while a server runs, ms. */
  rssSampleMs: 30_000,
  /** JSON-RPC message cap, bytes (larger → disconnect). */
  messageBytes: 1_000_000,
  /** stderr ring buffer, bytes. */
  stderrBytes: 64 * 1024,
  /** One tool call, ms. */
  callTimeoutMs: 30_000,
  /** Tool description / schema / one result / all results in a turn, characters. */
  descMax: 500,
  schemaMax: 4_000,
  resultMax: 4_000,
  turnResultsMax: 12_000,
  /** A stdio server stops after this long without calls, ms. */
  idleStopMs: 10 * 60_000,
  /** RSS cap of a running server, MB. */
  rssMaxMb: 512,
} as const;
