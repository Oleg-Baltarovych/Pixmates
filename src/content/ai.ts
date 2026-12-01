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

// --- A turn ---
/** Whole-turn timeout, ms, tool waits included: generous for a local model's first token, short enough to end a hang. */
export const TURN_TIMEOUT_MS = 60_000;
/** Tool-loop step cap (SPEC §6.4, ADR 013): 4 with built-in tools only, 6 once MCP tools are offered. */
export const STEP_CAP = { builtin: 4, mcp: 6 } as const;
/**
 * Conversation history kept in a prompt, in estimated tokens. Far below the Haiku 100k prompt tier (F9: tier 2 prices
 * are 5×), and a full history costs ≈ 0.6 % of `DAILY_TOKEN_BUDGET` a turn.
 */
export const HISTORY_MAX_TOKENS = 6_000;
/** Stored conversations older than this many days are pruned on open (migration 002). */
export const HISTORY_KEEP_DAYS = 30;
/** Memory facts in a prompt: 3–7 (SPEC §6.5); `textMax` per fact (it is user-visible and editable text). */
export const MEMORY_FACTS = { min: 3, max: 7, textMax: 200 } as const;

// --- Budget (D-41) ---
/** Tokens per local day, input + output (reasoning counted as output), for every provider. Used up → template lines. */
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

// --- MCP limits (ADR 013 §3): only the policy tests read them in M2; the client lands in M-MCP ---
export const MCP_LIMITS = {
  callsPerTurn: 8,
  callsPerServerPerMin: 30,
  toolsOffered: 20,
  serversConfigured: 8,
  serversRunning: 4,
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
