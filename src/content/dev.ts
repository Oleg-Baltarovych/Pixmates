// Dev companion numbers (plan docs/plans/2026-12-04-m4.md «Content», ADR 018 / 019; M4-02). Data only: the local
// server, hook / MCP caps and rates, the reactions to Claude Code / CI / MCP signals, the CI watcher, the exec runner
// and the handoff queue. Starting values: persona-designer and the owner tune them by feel (M4-25). No new pose:
// every anim is one all 8 built-in packs have, every mark one of `HeadMark` (plan check (h)).
import type { AnimName, FxMark } from '../core/types.ts';

const KIB = 1024;
const MIB = 1024 * KIB;

/** Token bucket: `burst` requests back to back, `perMin` on average (ADR 018 §4). */
export interface RateLimit {
  readonly burst: number;
  readonly perMin: number;
}

// ---- Local server (ADR 018) ----
/** Hook body cap; a larger body is drained up to `HOOK_DRAIN_MAX`, answered 204 and produces the event without fields. */
export const HOOK_BODY_MAX = 64 * KIB;
export const HOOK_DRAIN_MAX = 4 * MIB;
/**
 * Hooks over their bucket's rate: `204` and dropped, so Claude Code never sees an error. Two buckets (M4-09 security
 * review), split in `hooks-route.ts`, so a subagent storm cannot starve the events a reaction must not miss:
 * - lifecycle (`SessionStart`, `SessionEnd`, `Stop`, `StopFailure`, `PermissionRequest`, `Notification`): about one
 *   per turn or prompt per session; the burst covers every `DEV_SLOTS_MAX` session ending at once, twice over;
 * - activity (`SubagentStart`, `SubagentStop`, `PostToolUseFailure`): many per turn (parallel helpers, retries).
 */
export const HOOK_LIFECYCLE_RATE = { burst: 16, perMin: 120 } as const satisfies RateLimit;
export const HOOK_ACTIVITY_RATE = { burst: 30, perMin: 240 } as const satisfies RateLimit;
/** The hooks JSON we generate sets `timeout` (seconds) so a stuck Pixmates never holds Claude Code. */
export const HOOK_TIMEOUT_S = 2;
/** Hook `tool_name` / `agent_type` kept only up to this length (charset `[A-Za-z0-9_:.-]`, ADR 018 §2); longer → null. */
export const HOOK_NAME_MAX = 64;
/** Hook `session_id` (a UUID today) refused above this length; main maps it to a slot and never stores it. */
export const HOOK_SESSION_ID_MAX = 128;
export const MCP_BODY_MAX = 64 * KIB;
export const MCP_RATE = { burst: 10, perMin: 60 } as const satisfies RateLimit;
/** MCP `say` text cap (chars) and its own rate (+ quiet hours), not the 10-min line gap (Q9). */
export const MCP_SAY_MAX = 280;
export const MCP_SAY_RATE = { burst: 2, perMin: 3 } as const satisfies RateLimit;
export const NOTIFY_TITLE_MAX = 80;
/** `http.Server` limits; `keepAliveTimeoutMs` closes idle sockets (M4-01 review deferral). */
export const LOCAL_SERVER = {
  maxConnections: 16,
  headersTimeoutMs: 5_000,
  requestTimeoutMs: 10_000,
  keepAliveTimeoutMs: 5_000,
  /**
   * How often Node checks `headersTimeout` / `requestTimeout` (`connectionsCheckingInterval`; its default 30 s would
   * let a stalled request outlive both by up to that much). Runs only while the listener is up.
   */
  checkIntervalMs: 1_000,
} as const satisfies LocalServerLimits;
/**
 * A rejected or rate-dropped request of one kind (route + status) logs its first line, then only a counted summary
 * (`(+N more)`) at most once per this gap; the listener's close flushes what is left. A flood cannot fill the log.
 */
export const LOCAL_SERVER_LOG_GAP_MS = 30_000;
/** The most the quit waits for the listener to close and its in-flight requests to settle before the DB closes. */
export const LOCAL_SERVER_CLOSE_MAX_MS = 2_000;
/** The `http.Server` limits the listener applies (`LOCAL_SERVER`'s shape; tests inject small ones). */
export interface LocalServerLimits {
  readonly maxConnections: number;
  readonly headersTimeoutMs: number;
  readonly requestTimeoutMs: number;
  readonly keepAliveTimeoutMs: number;
  readonly checkIntervalMs: number;
}

// ---- Reactions ----
export type DevSignalKey =
  | 'agent.session-start'
  | 'agent.needs-you'
  | 'agent.done'
  | 'agent.failed'
  | 'agent.helpers-start'
  | 'agent.helpers-stop'
  | 'agent.session-end'
  | 'ci.running'
  | 'ci.red'
  | 'ci.green'
  | 'handoff.taken'
  | 'mcp.emote'
  | 'mcp.say'
  | 'mcp.notify';

/**
 * Signals that only update facts and never react: helpers react on 0 → 1 only, `helpers-stop` just counts down (plan
 * M4 Design → Core). They have no `DEV_REACTIONS` row, so the core cannot show, queue or cool one down.
 */
export const DEV_FACT_ONLY = ['agent.helpers-stop'] as const satisfies readonly DevSignalKey[];
/** A signal with a reaction row. */
export type DevReactionKey = Exclude<DevSignalKey, (typeof DEV_FACT_ONLY)[number]>;

/** Line moments a dev reaction may ask for (`line.<id>.<moment>`, texts: M4-20); the core still gates them. */
export type DevLineMoment = 'ciRed' | 'ciGreen' | 'handoffTaken' | 'helpers';

export interface DevReaction {
  /** SPEC §4.1 priority: needs-you 90, done / failed 65 (above chat 62), the rest 50. */
  readonly priority: number;
  /** Pack animation played; null = chosen by the signal (MCP `emote` maps its emotion). */
  readonly anim: AnimName | null;
  readonly mark: FxMark | null;
  readonly holdMs: number;
  /**
   * Per `scope` (a Claude Code session slot, or the whole character). 0 = no time cooldown (dedup rule below). A slot's
   * memory goes with the slot: a session that ends, is pruned or evicted starts over. Rows whose signal creates or
   * removes the slot (session start / end) are therefore global, else their cooldown never applies.
   */
  readonly cooldownMs: number;
  readonly scope: 'slot' | 'global';
  /**
   * `scope: 'slot'` only: the least gap between two fires of the row across all slots (0 for global rows). A new
   * session id is a new slot with no cooldown memory, so a caller rotating ids would otherwise get a reaction (and a
   * mood move) per call; the floor caps that at one per `globalFloorMs` (M4-10 security review m2).
   */
  readonly globalFloorMs: number;
  readonly line: DevLineMoment | null;
  /**
   * The row's line skips the global line gap (D-51: a red CI must not be lost to an earlier line); quiet hours, hidden
   * and away still drop it, and it still stamps the gap for the lines after it.
   */
  readonly gapExempt: boolean;
  /** Wakes a character asleep from user idle for the reaction (false = dropped while it sleeps; lock / suspend never). */
  readonly wakes: boolean;
  /**
   * Extra dedup the core applies besides the cooldown: `run` = once per run id (CI red, a backstop). Green-after-red is
   * `ciStep`'s alone (`core/dev/ci.ts`): it saw reds the engine never did (its silent baseline).
   */
  readonly dedup: 'none' | 'run';
}

const SEC = 1_000;
const MIN = 60 * SEC;

/** One row per signal kind. Silent reactions cool down in seconds to minutes (Q2, D-27 analogue). */
export const DEV_REACTIONS = {
  'agent.session-start': {
    priority: 50,
    anim: 'wave',
    mark: null,
    holdMs: 2 * SEC,
    cooldownMs: 10 * MIN,
    scope: 'global',
    globalFloorMs: 0,
    line: null,
    gapExempt: false,
    wakes: false,
    dedup: 'none',
  },
  'agent.needs-you': {
    priority: 90,
    anim: 'worried',
    mark: 'exclaim',
    holdMs: 3 * SEC,
    cooldownMs: 60 * SEC,
    scope: 'slot',
    globalFloorMs: 10 * SEC,
    line: null,
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'agent.done': {
    priority: 65,
    anim: 'happy',
    mark: 'heart',
    holdMs: 2 * SEC,
    cooldownMs: 90 * SEC,
    scope: 'slot',
    globalFloorMs: 15 * SEC,
    line: null,
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'agent.failed': {
    priority: 65,
    anim: 'worried',
    mark: 'sweat',
    holdMs: 2 * SEC,
    cooldownMs: 120 * SEC,
    scope: 'slot',
    globalFloorMs: 15 * SEC,
    line: null,
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'agent.helpers-start': {
    priority: 50,
    anim: 'think',
    mark: null,
    holdMs: 2 * SEC,
    cooldownMs: 5 * MIN,
    scope: 'slot',
    globalFloorMs: 30 * SEC,
    line: 'helpers',
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'agent.session-end': {
    priority: 50,
    anim: 'wave',
    mark: null,
    holdMs: 2 * SEC,
    cooldownMs: 10 * MIN,
    scope: 'global',
    globalFloorMs: 0,
    line: null,
    gapExempt: false,
    wakes: false,
    dedup: 'none',
  },
  'ci.running': {
    priority: 50,
    anim: 'think',
    mark: null,
    holdMs: 2 * SEC,
    cooldownMs: 5 * MIN,
    scope: 'global',
    globalFloorMs: 0,
    line: null,
    gapExempt: false,
    wakes: false,
    dedup: 'none',
  },
  'ci.red': {
    priority: 65,
    anim: 'worried',
    mark: 'sweat',
    holdMs: 3 * SEC,
    cooldownMs: 0,
    scope: 'global',
    globalFloorMs: 0,
    line: 'ciRed',
    gapExempt: true,
    wakes: true,
    dedup: 'run',
  },
  'ci.green': {
    priority: 65,
    anim: 'happy',
    mark: 'heart',
    holdMs: 3 * SEC,
    cooldownMs: 0,
    scope: 'global',
    globalFloorMs: 0,
    line: 'ciGreen',
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'handoff.taken': {
    priority: 50,
    anim: 'happy',
    mark: null,
    holdMs: 2 * SEC,
    cooldownMs: 10 * SEC,
    scope: 'global',
    globalFloorMs: 0,
    line: 'handoffTaken',
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'mcp.emote': {
    priority: 50,
    anim: null,
    mark: null,
    holdMs: 3 * SEC,
    cooldownMs: 5 * SEC,
    scope: 'global',
    globalFloorMs: 0,
    line: null,
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'mcp.say': {
    priority: 50,
    anim: 'talk',
    mark: null,
    holdMs: 3 * SEC,
    cooldownMs: 20 * SEC,
    scope: 'global',
    globalFloorMs: 0,
    line: null,
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
  'mcp.notify': {
    priority: 50,
    anim: 'wave',
    mark: 'question',
    holdMs: 3 * SEC,
    cooldownMs: 30 * SEC,
    scope: 'global',
    globalFloorMs: 0,
    line: null,
    gapExempt: false,
    wakes: true,
    dedup: 'none',
  },
} as const satisfies Record<DevReactionKey, DevReaction>;

/**
 * How long a dev reaction waits in the queue behind a drag, a switch, the menu or an equal reaction (the cursor queue's
 * `PENDING_MAX_AGE_MS` is 3 s: a poke is stale after that, a needs-you is not). At most the needs-you cooldown.
 */
export const DEV_PENDING_MAX_AGE_MS = 30 * SEC;

/** Claude Code sessions tracked at once, and when an unseen slot is pruned (helper counter per slot). */
export const DEV_SLOTS_MAX = 8;
export const DEV_SLOT_TTL_MS = 6 * 60 * MIN;
/**
 * New session slots main mints (`createSessionSlots`); past it a new session id goes to the shared bare slot. The burst
 * covers every `DEV_SLOTS_MAX` session seen at once, twice over; a caller rotating ids then gets `perMin` slots a
 * minute (M4-10 security review m2; the core's `globalFloorMs` caps the reactions on top).
 */
export const DEV_SLOT_MINT_RATE = { burst: 2 * DEV_SLOTS_MAX, perMin: DEV_SLOTS_MAX } as const satisfies RateLimit;
/** Longest slot id main may mint (the core refuses a longer one). */
export const DEV_SLOT_ID_MAX = 64;
/**
 * How long a notice stays over the character unless hovered / focused: `NOTICE_SHOW_MS`, plus `NOTICE_READ_MS_PER_CHAR`
 * for each character of its text (M4-24: a long quote gets time to be read), at most `NOTICE_SHOW_MAX_MS`.
 */
export const NOTICE_SHOW_MS = 8 * SEC;
/** ≈ 15 characters a second: a slow, careful reading pace for a second language. */
export const NOTICE_READ_MS_PER_CHAR = 65;
export const NOTICE_SHOW_MAX_MS = 25 * SEC;
/**
 * The first-run welcome's own show time (MD-08 review): the card holds ≈ 300 characters (line + heading + 3 hints + the
 * AI note) ≈ 20 s at `NOTICE_READ_MS_PER_CHAR`, and it shows unasked, once per profile, so the user may need a moment to
 * notice it and try a hint: about twice the reading time. Kept under `NOTICE_HOLD_MAX_MS`, so a hover or keyboard
 * focus still keeps it the rest of that minute. Dev notices keep the scaled `NOTICE_SHOW_MS` read time.
 */
export const NOTICE_WELCOME_SHOW_MS = 45 * SEC;
/**
 * Longest a notice bubble stays after main last showed a notice, held or not (M4-24): a page that never releases
 * `chat:notice-hold` cannot keep it over the desktop. Long enough to read a notice while hovering it.
 */
export const NOTICE_HOLD_MAX_MS = 60 * SEC;

/** Mood deltas (SPEC §4.5, Q8): small; failures lower mood a little, never affinity. */
export const DEV_MOOD = {
  done: { mood: 2, affinity: 0 },
  green: { mood: 3, affinity: 0 },
  failed: { mood: -2, affinity: 0 },
  red: { mood: -2, affinity: 0 },
} as const satisfies Record<string, { readonly mood: number; readonly affinity: number }>;

// ---- CI watcher (ADR 019 §3) ----
/** Never below 60 s (GitHub rate limits). */
export const CI_POLL_ACTIVE_MS = 60 * SEC;
export const CI_POLL_IDLE_MS = 5 * MIN;
/** A Claude Code event within this window keeps the active cadence. */
export const CI_ACTIVE_WINDOW_MS = 30 * MIN;
/**
 * A settled run first seen on a branch is told when gh's `createdAt` is after the tracker's last good look, give or
 * take this much clock difference between the PC and GitHub (D-59). Below the shortest poll period, so a red told
 * once is never new again; a red created this long before CI is enabled may be told at the enable.
 */
export const CI_RUN_CLOCK_SKEW_MS = 30 * SEC;
/**
 * How many red run ids (told or seen at a baseline, on any branch) the tracker remembers, so switching between
 * branches never re-tells one (oldest dropped first).
 */
export const CI_TOLD_REDS_MAX = 16;
/**
 * A poll still running this long after its start is abandoned (an error `timeout`, its late result dropped): above
 * its worst bounded case, four runner calls of `EXEC_TIMEOUT_MS` each plus the repo guard's file reads (M4-25).
 */
export const CI_POLL_STUCK_MS = 2 * MIN;

// ---- Exec runner (ADR 019 §2) ----
export const EXEC_TIMEOUT_MS = 15 * SEC;
export const CI_LOG_TIMEOUT_MS = 30 * SEC;
/**
 * After a child exits, how long its pipes may stay silent before the runner settles with what it has read (each chunk
 * read after the exit restarts the wait; the call timeout still bounds it): a grandchild that inherited stdout (a gh /
 * git helper) must not hold a call until the timeout, and a stalled loop must not cut off the child's last pipe buffer
 * (M4-25 finding 2, Linux CI).
 */
export const EXEC_EXIT_DRAIN_MS = 500;
/** JSON and short text calls (branch, origin URL) over this are refused. */
export const EXEC_JSON_MAX = 256 * KIB;
/** stderr is read only to classify a failure (never logged or returned): the first this-many bytes are scanned. */
export const EXEC_STDERR_SCAN_MAX = 4 * KIB;
/** Longest branch name passed to `gh run list --branch=` (git's own ref limit is the filesystem's; GitHub's 255). */
export const GIT_BRANCH_MAX = 255;
/** The log call keeps the last this-many bytes; the model sees at most `CI_LOG_TAIL_MAX` chars of them. */
export const CI_LOG_READ_MAX = 1 * MIB;
/**
 * The «Чому червоний?» attachment (one `ci-log` block: workflow, job and step names with their labels, then the log
 * tail) must fit the clipboard block `DAILY_BUDGET_MIN` is derived from (`CLIPBOARD_MAX` 4 000), or every `explain-ci`
 * plans as over budget at the minimum budget: 3 500 + 3 × 96 + 128 = 3 916 (M4-06 review: was 6 000; a content test
 * checks the sum). Literal, not derived: `content/ai.ts` imports this file.
 */
export const CI_LOG_TAIL_MAX = 3_500;
/**
 * `gh` JSON (M4-14, zod in `git-ci.ts`): a raw text field (workflow / job / step name, status, url, date) longer than
 * this refuses the whole reply; names are then cleaned and cut to `CI_NAME_MAX`.
 */
export const CI_RAW_TEXT_MAX = 1_024;
/** `gh run view --json jobs`: more jobs than this refuses the reply (GitHub's matrix limit is 256 jobs per workflow). */
export const CI_JOBS_MAX = 256;
/** Steps per job in that reply (GitHub allows 1 000 steps in a job). */
export const CI_STEPS_MAX = 1_000;
/**
 * An ANSI OSC body (title, hyperlink) longer than this is not a sequence: only this much after `ESC ]` / U+009D is
 * stripped, so an unterminated OSC cannot hide the rest of the log (M4-13/14 security review).
 */
export const CI_LOG_OSC_MAX = 2 * KIB;
/**
 * The picked repo's git metadata read before git runs in it (`companion/repo-guard.ts`: `.git` file, `commondir`,
 * `config`, `config.worktree`, `info/attributes`, `objects/info/alternates`): a file over this refuses the repo.
 */
export const GIT_META_READ_MAX = 64 * KIB;
/**
 * The repo guard's walk of git's own `refs/` and `objects/pack/` (every entry must be a plain file or folder, no link):
 * more entries than this in total refuses the repo (repo-guard security re-review). Loose refs past this are rare
 * (`git pack-refs` / `gc` packs them).
 */
export const GIT_META_WALK_MAX = 10_000;
/** Workflow / job / step name cap after `cleanName` (ADR 019 §4). */
export const CI_NAME_MAX = 96;
/** The attachment's own label text around the names and the tail (`workflow:`, `job:`, `step:`, line breaks). */
export const CI_ATTACHMENT_LABELS_MAX = 128;

// ---- Handoff (SPEC §7) ----
export const HANDOFF_TITLE_MAX = 120;
export const HANDOFF_BODY_MAX = 4_000;
export const HANDOFF_QUEUE_MAX = 5;
export const HANDOFF_TTL_MS = 24 * 60 * MIN;
export const HANDOFF_KEEP_DAYS = 7;
/** `draft_handoff` calls per chat turn. */
export const DRAFT_HANDOFF_PER_TURN = 1;
/**
 * Draft cards main holds in memory (M4-15, `companion/handoffs.ts`), all conversations together: past it the oldest
 * draft expires. A draft also expires `HANDOFF_TTL_MS` after it was drafted (a card left for a day is stale).
 */
export const HANDOFF_DRAFTS_MAX = 5;

// ---- Settings IPC (M4-16) ----
/**
 * A resolved repo pick waits this long for the user's confirmation of the slug shown (`dev:confirm-repo`); later the
 * pick is dropped and must be made again.
 */
export const DEV_REPO_CONFIRM_TTL_MS = 10 * MIN;
/** `dev:pick-repo` / `dev:check-gh` (each runs git / gh): one budget. */
export const DEV_PROBE_RATE = { burst: 3, perMinute: 12 } as const;
/** `dev:get` reuses the stored repo's last git probe this long (M4-24: a page pulling the view runs no git per call). */
export const DEV_PROBE_CACHE_MS = 5 * SEC;
/** `dev:status` pushes at most once per this gap (a burst of hook events coalesces into one trailing push). */
export const DEV_STATUS_PUSH_GAP_MS = 1 * SEC;

/**
 * `--perf-dev-companion` (M4-23): after the listener is up, when the one hook burst runs, ms (room for a «listening»
 * phase after the `pnpm perf` warm-up).
 */
export const PERF_DEV_HOOK_BURST_MS = 60 * SEC;
/** `--perf-dev-companion`: when the one self MCP call runs after the listener is up, ms (an «after the burst» phase first). */
export const PERF_DEV_MCP_CALL_MS = 120 * SEC;

// ---- Claude Code plugin (ADR 021, plan docs/plans/2026-12-10-m4b.md) ----
/**
 * The port the plugin's `.mcp.json` points at (`${PIXMATES_MCP_PORT:-47311}`). First enable and «Новий порт» try it
 * before port 0. Below the Windows dynamic range (49152+), outside the owner box's excluded ranges (M4B-00).
 */
export const DEV_PLUGIN_PORT = 47_311;
/** `claude-code.json` above this many bytes is refused unread (scripts and `dev:check-connection` alike). */
export const CONNECTION_FILE_MAX = 4 * KIB;
/** Events from both the plugin and the manual config within this window → settings show «both» (double events). */
export const DEV_VIA_BOTH_WINDOW_MS = 10 * MIN;
/**
 * `send.ps1` connect and I/O timeouts. The scripts hold their own copies (no imports in PowerShell); a test ties them.
 * Together ≤ 1.0 s: `SessionEnd` hooks share a 1.5 s budget a plugin cannot raise (ADR 021 re-check 2026-12-18).
 */
export const PLUGIN_SCRIPT_CONNECT_MS = 500;
export const PLUGIN_SCRIPT_IO_MS = 500;
/** `hooks.json` `timeout` (seconds) on the sync `Stop` / `StopFailure` hooks; `SessionEnd` gets none (ADR 021 §4). */
export const PLUGIN_HOOK_TIMEOUT_S = 5;
