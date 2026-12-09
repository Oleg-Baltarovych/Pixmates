// AI numbers (SPEC §6.3–6.5, plan M2 Design → Content, ADR 013 §3, ADR 017). Data only: the AI worker, main and the core
// read them, nothing is hard-coded there. Limits are in characters unless the name says otherwise. Starting values the
// owner tunes after the real session (M2-31); the two lifecycle timers are the ones D-41 names.
import type { MoodBand } from '../core/types.ts';
import { DRAFT_HANDOFF_PER_TURN } from './dev.ts';

// --- Text limits (untrusted text is always cut to one of these before it reaches a prompt) ---
/** Clipboard text attached to the first message of an «explain this» turn: ≈ 1.3k tokens, room for a long stack trace. */
export const CLIPBOARD_MAX = 4_000;
/**
 * «Explain» reads at most `CLIPBOARD_MAX × CLIPBOARD_PRECUT` characters of the clipboard into the prompt input; the
 * data-block helper cuts the rest and marks it truncated (the precut only keeps a huge clipboard out of memory).
 */
export const CLIPBOARD_PRECUT = 2;
/**
 * «Explain» first takes at most `CLIPBOARD_MAX × CLIPBOARD_SCAN` (+ twice the longest dev token, so a token that starts
 * inside it is read whole) raw clipboard characters: normalizing and masking a 10 MB paste on main's thread would
 * stall it. Generous, like the data block's own scan factor: normalization mostly shrinks text (M4-24).
 */
export const CLIPBOARD_SCAN = 8;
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

/**
 * The dev-companion built-ins of M4 (SPEC §6.4, §7), offered only while their feature is on (`core/ai/turn.ts`
 * `availableTools`): `get_dev_status` with hooks or the CI watcher, `get_ci_failure` with a red run's failure in the
 * tracker, `draft_handoff` (an in-app action: a draft card in the chat, handed over only by the user's «Передати») with
 * the MCP server. Not in `BUILTIN_TOOLS`: their args and port variants exist (M4-07, `shared/tools.ts`
 * `DEV_TOOL_ARGS`), their descriptions and runners land with M4-15; until then main passes every dev feature off, so
 * no plan offers them, and the tool host refuses a call of one.
 */
export const DEV_TOOLS = ['get_dev_status', 'get_ci_failure', 'draft_handoff'] as const;
export type DevToolId = (typeof DEV_TOOLS)[number];

/** Every tool a turn plan may offer, in the order they are offered. */
export const TURN_TOOLS = [...BUILTIN_TOOLS, ...DEV_TOOLS] as const;
export type TurnToolId = (typeof TURN_TOOLS)[number];

/**
 * Whether a built-in tool's result puts outside text into the prompt (D-43 review). An `untrusted` result taints the
 * rest of the turn (`core/ai/turn.ts` `taintAfterStep` adds `external`), so `remember_fact` is no longer offered and is
 * refused if called. Any text the user or another program controls (process, volume, adapter or host names) is
 * untrusted; when in doubt, mark it untrusted.
 */
export const BUILTIN_TOOL_RESULT: Record<TurnToolId, 'untrusted' | 'trusted'> = {
  /** The OS and CPU model strings come from the system (and the vendor's registry text). */
  get_system_summary: 'untrusted',
  /** Process names are chosen by whoever ships the program. */
  get_top_processes: 'untrusted',
  /**
   * Drive letters and sizes only today (no volume labels, M2-12), so nothing in it is outside text; kept untrusted
   * fail-safe, so a later field (a label, a path) cannot slip in clean.
   */
  get_disk_usage: 'untrusted',
  /**
   * Trusted: the result is built by main from fixed values only (online flag, connection kind from a closed set,
   * numbers) — no adapter name, SSID or host. M2-13 must keep it that way or flip this entry.
   */
  get_network_status: 'trusted',
  /** Trusted: the result is main's fixed confirmation (saved / refused + fact id), never the fact text read back. */
  remember_fact: 'trusted',
  /** Claude Code event kinds, times, `tool_name` and the git branch: names other programs choose (F4). */
  get_dev_status: 'untrusted',
  /** Workflow / job / step names and the failed steps' log tail: anyone who can push controls them (SPEC §7). */
  get_ci_failure: 'untrusted',
  /** Trusted: main's fixed confirmation (card shown / refused), never the draft read back (plan M4 Design → Core). */
  draft_handoff: 'trusted',
};

/**
 * Per-turn caps main enforces on built-in calls (`main/ai-host/tools.ts`, M2-13 review), answered with the generic
 * denial: `calls` built-in calls run per turn (2 per step at the 4-step cap: «CPU and RAM» plus a summary fit), of
 * them at most `remember` `remember_fact` calls (one answer rarely holds more than two lasting facts) and `handoff`
 * `draft_handoff` calls (one card per answer; `core/ai/turn.ts` `overTurnCap`). Dev tools count towards `calls`.
 */
export const BUILTIN_TOOL_TURN_CAPS = { calls: 8, remember: 2, handoff: DRAFT_HANDOFF_PER_TURN } as const;

// --- A turn ---
/**
 * Whole-turn timeout, ms: generous for a local model's first token, short enough to end a hang. Built-in tool waits
 * count; time spent waiting for the user's approval of an MCP call does not (ADR 013: the clock pauses while a
 * confirmation is pending, the approval has its own expiry).
 */
export const TURN_TIMEOUT_MS = 60_000;
/**
 * Main's own turn and `ai:test` deadline runs this much past the worker's (`TURN_TIMEOUT_MS` / `PROBE_TIMEOUT_MS`), ms:
 * the worker normally ends a slow turn itself (`stopped{timeout}`); main's timer only catches a worker that stopped
 * answering (a cold start that never says `ready`, a runner that never settles), then aborts and recycles it (M2-18).
 */
export const MAIN_DEADLINE_GRACE_MS = 5_000;
/** Tool-loop step cap (SPEC §6.4, ADR 013): 4 with built-in tools only, 6 once MCP tools are offered. */
export const STEP_CAP = { builtin: 4, mcp: 6 } as const;
/**
 * Conversation history kept in a prompt, in estimated tokens. Far below the Haiku 100k prompt tier (F9: tier 2 prices
 * are 5×). Every step of a turn re-sends the prefix and the history, so a full-history turn costs about
 * `(STABLE_PREFIX_TOKENS_EST + HISTORY_MAX_TOKENS) × steps`: 6 000 a step, 24 000 for a 4-step built-in turn; the
 * reserved worst case (`turnEstimate`, ≈ 53k) still leaves ≥ 9 turns in `DAILY_TOKEN_BUDGET` (a test models this).
 */
export const HISTORY_MAX_TOKENS = 3_000;
/**
 * Estimated tokens of the stable prompt prefix (base rules + persona + speech, tool declarations, reply schema),
 * re-sent on every step. Measured offline at M4-15 (`tests/unit/main/ai-prefix.test.ts`, chars / `CHARS_PER_TOKEN_EST`
 * over the longest character × locale × reply mode): instructions 3 750 + reply schema 291 + tool declarations 2 887
 * (M2 tools) / 4 893 (+ the three dev tools) = 6 928 / 8 934 chars ≈ 2 310 / 2 978 tokens (≈ 1 730 / 2 234 at 4 chars a
 * token). Was 1 500 (an M2 guess, already below the M2 tools). M2-27 / M4-27 replace it with the live cached-prefix
 * number (`main/ai/service.ts`).
 */
export const STABLE_PREFIX_TOKENS_EST = 3_000;
/**
 * Characters per token for estimating untrusted text (message, clipboard, memory facts) before a call. Conservative:
 * English runs ≈ 4 chars a token, Cyrillic ≈ 2.5–3; 3 matches the `CLIPBOARD_MAX` ≈ 1.3k-token note above.
 */
export const CHARS_PER_TOKEN_EST = 3;
/**
 * Tool results re-sent in one step's prompt, estimated tokens. A step re-sends every earlier result: by the last step
 * of a built-in turn that is up to 3 results of `TOOL_RESULT_MAX` (≈ 667 tokens each); 2 000 covers that worst step and
 * over-counts the earlier ones (the estimate is a reservation, the real usage is counted after the call).
 */
export const STEP_TOOL_RESULTS_TOKENS_EST = 2_000;
/**
 * Output tokens one step may produce (reasoning included); the worker passes it as the step's `maxOutputTokens`
 * (M2-16) and the provider middleware caps every call at it whatever the caller passed (`main/ai/providers.ts`, M2-14
 * review), so the estimate is a real bound. `SAY_MAX` 1 200 chars ≈ 400 tokens + the JSON wrapper + low-effort
 * reasoning (F9) fit with room. 1 500 since the M2-29 review (was 1 000): Haiku / Opus adaptive thinking shares this
 * cap, and a `length` finish cuts the reply (the eval report counts `length` finishes per case for M2-27).
 */
export const STEP_OUTPUT_TOKENS_MAX = 1_500;
/**
 * SDK retries per model call (`maxRetries`, M2-16 passes it explicitly; the SDK default is 2). 0: a retry re-sends the
 * whole prompt inside the turn's `TURN_TIMEOUT_MS` (a back-off can eat the clock and the user sees nothing), while a
 * `busy` reply is shown in character at once and the user retries when the provider's `retry-after` allows (M2-18/21).
 * One owner of retries: the user, never the SDK and never an automatic turn replay.
 */
export const PROVIDER_MAX_RETRIES = 0;
/** `ai:test` probe timeout, ms (its own, on top of the caller's signal): one small GET, so a hang ends quickly. */
export const PROBE_TIMEOUT_MS = 10_000;
/**
 * The most bytes the Ollama probe reads of `/api/tags` (the installed-model list; ≈ 300 bytes a model, so ~800 models).
 * A longer reply is refused as `provider`, never parsed.
 */
export const PROBE_TAGS_MAX_BYTES = 256 * 1024;
/**
 * The most characters of an HTTP error body scanned for a billing / credit marker (`failureOfStatus`); the body itself
 * never leaves the worker (codes only).
 */
export const ERROR_BODY_SCAN_MAX = 4_000;
/**
 * The most history rows one read returns (`storage/db.ts` `loadMessages`; the bubble's history and the prompt window,
 * which `HISTORY_MAX_TOKENS` trims further). One below the port's `messagesMax` (64), so a full window plus the new
 * user message still fits a `turn` (a content test keeps it there).
 */
export const HISTORY_ROWS_MAX = 63;
/** Stored conversations older than this many days are pruned on open (migration 002). */
export const HISTORY_KEEP_DAYS = 30;
/**
 * Memory facts in a prompt: 3–7 (SPEC §6.5); `textMax` per fact (it is user-visible and editable text), checked on
 * write and on read (`storage/db.ts`). `storedMax`: facts kept at most; a full memory refuses `remember_fact` (the
 * user deletes facts in settings), so a model cannot grow the table without bound.
 */
export const MEMORY_FACTS = { min: 3, max: 7, textMax: 200, storedMax: 50 } as const;
/**
 * Wire text a cleaner shrinks (`cleanFactText`, `cleanBlockText`: memory facts, `draft_handoff`) is refused above this
 * many times its cleaned cap before cleaning runs (M4-07 security review): room for hidden characters and whitespace
 * runs, never an unbounded string in main's event loop.
 */
export const CLEAN_RAW_FACTOR = 2;

/**
 * The day part named in a prompt's state summary (SPEC §6.5 «час доби»), by the local hour it starts at, ascending from
 * 0 (the last one runs to midnight). Model-facing words; the summary is in the latest user message, so tuning these
 * never breaks the cached prefix.
 */
export const DAY_PARTS = [
  { fromHour: 0, part: 'night' },
  { fromHour: 5, part: 'morning' },
  { fromHour: 12, part: 'afternoon' },
  { fromHour: 18, part: 'evening' },
  { fromHour: 22, part: 'night' },
] as const;

/** The character's mood band as the state summary names it (model-facing English, like `DAY_PARTS`). */
export const MOOD_WORD: Record<MoodBand, string> = { low: 'a bit low', mid: 'calm', high: 'cheerful' };

// --- Budget (D-41) ---
/**
 * Tokens per local day. Counting rule: `inputTokens` (total, cached included) + `outputTokens` (reasoning included);
 * one counter = the sum over all providers for the local day. Simple and conservative: a cached prefix still counts in
 * full. Used up → template lines. Before a call the whole turn is reserved (`core/ai/turn.ts` `turnEstimate`). M2-27
 * measures the real numbers and the owner may relax this.
 * 500 000 (D-44, was 100 000 in D-41): the whole-turn reservation is ≈ 25k typical / ≈ 38k worst case (≈ 47k since
 * M2-29 A2), so 100k allowed only 6–12 turns a day; at Haiku prices 500k is ≤ $0.25 a day. The counting rule is
 * unchanged.
 */
export const DAILY_TOKEN_BUDGET = 500_000;
/**
 * The lowest daily budget a user (or a hand-edited `settings.json`) may set: one worst-case built-in turn, so a set
 * budget never silently means "no model calls". Basis: core `turnEstimate` with `STEP_CAP.builtin` 4 steps ×
 * (`STABLE_PREFIX_TOKENS_EST` 3 000 + `HISTORY_MAX_TOKENS` 3 000 + ⌈latest message / 3⌉ 2 256 + ⌈clipboard block / 3⌉
 * 1 419 + `STEP_TOOL_RESULTS_TOKENS_EST` 2 000 + `STEP_OUTPUT_TOKENS_MAX` 1 500) = 52 700, rounded up to the thousand
 * (M4-15: was 47 000 with the 1 500 prefix guess; M2-29 review: 45 000 with a 1 000 output cap). A stored budget ≥ 1
 * below it reads as this floor, not the default (`storage/settings.ts` `LOAD_FLOORS`, D-52); the D-44 default admits
 * 9 worst-case turns (≈ 18 typical). The real cached prefix replaces the estimate at M4-27.
 * Latest message = `USER_MESSAGE_MAX` 2 000 + the memory block (`UNTRUSTED_BLOCK_MAX` 4 000 + `DATA_BLOCK_RESERVE` 256)
 * + `PROMPT_FRAME_RESERVE` 512; clipboard block = `CLIPBOARD_MAX` 4 000 + 256 (escaping can fill each block to its cap,
 * so 7 × 200 raw fact chars was not the bound; M2-15 review: was 40 000). A content test checks the bounds against the
 * real `buildUserMessage` worst case and keeps this ≥ the estimate, < 1 000 above it and ≤ `DAILY_TOKEN_BUDGET`.
 * Derived, not an owner decision. There is no "off" value (D-44 keeps the budget as the safety net). M-MCP's 6-step
 * cap raises the worst case.
 */
export const DAILY_BUDGET_MIN = 53_000;
/** The measured cost per message replaces the preset hint once this many messages have been counted. */
export const MEASURED_HINT_MIN_MESSAGES = 20;

// --- Turn failures (plan M2 Design → Shared, template line moments) ---
/**
 * Why a turn ended without a model answer, as the worker reports it (`shared/ai-worker.ts` `error{code}` reuses these,
 * so they live in content: shared must not import core values; `core/ai/turn.ts` `failureMoment` maps them to lines):
 * `provider` = a provider error or a request Pixmates itself refused; `auth` = key invalid / revoked, billing or credit
 * (401 / 402 / 403, a 400 about billing); `local-down` = the local server is not running or the model is not pulled;
 * `offline` = no network; `timeout` = the answer was too slow (incl. HTTP 408 / 504); `busy` = the provider is
 * overloaded or rate-limited (429 / 503 / 529; transient); `model-unavailable` = the pinned cloud model is gone or not
 * open to this account (404 on a cloud preset; ADR 003 addendum). The HTTP mapping is `main/ai/providers.ts`
 * `failureOfStatus`. An abort is not a failure: the worker's end code is `TurnFailure | 'aborted'`, handled in its own
 * branch (the `abort` line moment); a worker crash after the `AI_WORKER_RESTARTS` cap maps to `provider` → `error`.
 */
export const TURN_FAILURES = [
  'provider',
  'auth',
  'local-down',
  'offline',
  'timeout',
  'busy',
  'model-unavailable',
] as const;
export type TurnFailure = (typeof TURN_FAILURES)[number];

// --- Lifecycle (ADR 017, D-41) ---
/** The hidden chat window is destroyed after this: long enough for «one more question», short enough to free the page. */
export const CHAT_KEEP_HIDDEN_MS = 2 * 60_000;
/** The AI utility process ends after this without a turn and with no chat window (D-41; owner tunes). */
export const AI_UNLOAD_IDLE_MS = 10 * 60_000;
/** The worker restarts after a crash at most `max` times per `windowMs`; then the chat shows an error until reopened. */
export const AI_WORKER_RESTARTS = { max: 3, windowMs: 10 * 60_000 } as const;
/**
 * A forked worker that has not said `ready` by then is recycled (a loss toward `AI_WORKER_RESTARTS`), ms. A cold start
 * loads the AI SDK and the providers (≈ 1 s on a slow disk); main's turn deadline would catch it 65 s later anyway.
 */
export const AI_WORKER_READY_TIMEOUT_MS = 15_000;
/** Messages held for a worker that is not `ready` yet: a turn, its tool results, an abort and a probe fit easily. */
export const AI_WORKER_QUEUE_MAX = 32;

// --- Sensing and streaming ---
/**
 * Gap between the two snapshots a CPU figure is computed from (ADR 016), ms: the processes for `get_top_processes`, the
 * system times for the load in `get_system_summary`. The tool call waits this long.
 */
export const TOP_SAMPLE_MS = 1_000;
/** Rows `get_top_processes` returns at most (SPEC §6.4 `limit ≤ 10`, ADR 016). */
export const TOP_PROCESSES_MAX = 10;
/** Entries one process snapshot reads at most (a desktop runs ≈ 200–500); the rest is not looked at. */
export const PROCESS_SCAN_MAX = 2_048;
/**
 * The process sample yields to the event loop (`setImmediate`) after this many per-pid native calls, so a 300–2 000
 * process scan never blocks main for long in one piece (ADR 016 consequences; measured in plan M2-12).
 */
export const PROCESS_YIELD_EVERY = 64;
/** A process exe name in a tool result, characters (untrusted text; Windows allows 260). */
export const PROCESS_NAME_MAX = 64;
/** The OS and CPU model strings in `get_system_summary`, characters (system text, untrusted). */
export const SYSTEM_TEXT_MAX = 96;
/** Main's gate on chat sends: on average `perMinute`, with `burst` back to back (a double Enter is not spam). */
export const CHAT_SEND_RATE = { burst: 3, perMinute: 12 } as const;
/** Main's gate on the other chat actions (copy, undo a fact, open a link) and settings links: a person clicking. */
export const CHAT_ACTION_RATE = { burst: 5, perMinute: 60 } as const;
/** Main's gate on settings writes (`ai:set`, keys, memory edits; one shared budget): a person editing, not a loop. */
export const SETTINGS_WRITE_RATE = { burst: 10, perMinute: 60 } as const;
/**
 * Main's gate on the chat controls (`chat:abort`, `chat:new`, `chat:close`; one shared budget, M2-29 review): roomy
 * enough that a person never loses an abort or a close, but a looping page cannot flood main.
 */
export const CHAT_CONTROL_RATE = { burst: 10, perMinute: 120 } as const;
/**
 * Main's gate on reads (`ai:get`, `ai:usage`, `memory:list` share one budget in settings; `chat:get-state` has its own
 * in chat; M2-29 review): a page pulls a few at load and after each change, never in a loop.
 */
export const IPC_READ_RATE = { burst: 20, perMinute: 240 } as const;
/** Main's gate on `ai:test` (each one a request to the provider). */
export const AI_TEST_RATE = { burst: 2, perMinute: 6 } as const;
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
