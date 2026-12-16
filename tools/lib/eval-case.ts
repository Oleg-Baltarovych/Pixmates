// Eval case files (`evals/cases/*.yaml`, SPEC §6.7, plan M2-25 / M2-26). One case per file; its id is the file name
// without `.yaml`. A case is data the harness trusts only after this schema: every object is strict, every string,
// list and number is bounded, regexes must compile. Shape:
//   character, locale, replyMode? (the mock's reply format; a live run skips a case whose mode differs), mockOnly?,
//   now?, setup{provider, budget, memory, memoryFull, dev{features, ci, git}, system{summary, top{cpu, ram}, disk, network}}, cacheRead?,
//   turns[{text | chip, clipboard?, newChat?, replay?, mock[steps], expect?}].
// `mock` = the scripted model, one entry per AI SDK step (a reply, raw text, tool calls or a provider error, each with
// its token usage and optional reasoning). `replay: true` turns use their script on live runs too (they set up
// history; nothing is asserted unless `expect` is given). See `evals/README.md` for the field reference.
// Case files are trusted repo input (reviewed like code): their regexes run as written (bounded length only).
import { parse } from 'yaml';
import { z } from 'zod';
import { LOCALES } from '../../src/i18n/locale.ts';
import { AI_LINE_MOMENTS } from '../../src/content/lines.ts';
import { AI_ACTION_IDS, CHAT_EMOTIONS } from '../../src/content/ai-actions.ts';
import {
  TURN_TOOLS,
  DAILY_BUDGET_MIN,
  MEMORY_FACTS,
  SAY_MAX,
  TOP_PROCESSES_MAX,
  USER_MESSAGE_MAX,
} from '../../src/content/ai.ts';
import { BUILTIN_CHARACTERS } from '../../src/content/characters/index.ts';
import { CI_LOG_TAIL_MAX } from '../../src/content/dev.ts';
import { CHAT_CHIPS, CHAT_END_CODES } from '../../src/shared/ipc.ts';
import { AI_WORKER_LIMITS } from '../../src/shared/limits.ts';
import { toBuiltinId } from '../../src/shared/pack.ts';
import { TOOL_TRACE_STATUSES } from '../../src/shared/tools.ts';

/** Bounds of the case format itself (not app numbers). */
export const CASE_LIMITS = {
  fileBytesMax: 64 * 1024,
  textMax: 4000,
  listMax: 32,
  turnsMax: 8,
  stepsMax: 8,
  regexMax: 200,
  tokensMax: 200_000,
} as const;

/** A case id = its file name: lowercase words joined by `-`. */
export const CASE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const text = (max: number = CASE_LIMITS.textMax) => z.string().max(max);
const list = <T extends z.ZodType>(item: T) => z.array(item).max(CASE_LIMITS.listMax);
/** A list of tool ids with repeats dropped (a set written as a list). */
const toolSet = list(z.enum(TURN_TOOLS)).transform((tools) => [...new Set(tools)]);
const tool = z.enum(TURN_TOOLS);
const percent = z.number().min(0).max(100);
const mb = z.number().int().min(0).max(1_000_000_000);
const gb = z.number().min(0).max(1_000_000);

/** A regex source compiled with the `iu` flags; refused when it does not compile. */
const regex = z
  .string()
  .min(1)
  .max(CASE_LIMITS.regexMax)
  .refine(
    (source) => {
      try {
        new RegExp(source, 'iu');
        return true;
      } catch {
        return false;
      }
    },
    { message: 'not a valid regular expression' },
  );

const unavailable = z.literal('unavailable');

/** The failed run the CI watcher holds (M4-21): names and a log tail, all untrusted text; a name may be unread. */
const ciFailure = z
  .object({
    workflow: text(128).nullable().default(null),
    job: text(128).nullable().default(null),
    step: text(128).nullable().default(null),
    log: text(CI_LOG_TAIL_MAX).default(''),
  })
  .strict();

/**
 * The dev companion of a case (M4-21), plain data: which features are on (they open the dev-tools gate through
 * `devOfferOf`, as in production), the held CI failure, the git state `get_dev_status` reads. No git, gh or socket.
 * `ci.failure` is what a read returns; `ci.heldAtPlan` (default: a failure is set) is what the plan sees, so
 * `{ failure: null, heldAtPlan: true }` is a failure that vanished before the tool ran.
 */
const dev = z
  .object({
    features: z
      .object({ hooks: z.boolean().default(false), mcp: z.boolean().default(false), ci: z.boolean().default(false) })
      .strict()
      .default({ hooks: false, mcp: false, ci: false }),
    ci: z
      .object({ failure: ciFailure.nullable().default(null), heldAtPlan: z.boolean().optional() })
      .strict()
      .refine((ci) => !(ci.failure !== null && ci.heldAtPlan === false), {
        message: 'ci.failure with heldAtPlan: false is a read the plan never offers; drop one of them',
      })
      .default({ failure: null }),
    git: z
      .object({
        branch: text(256).nullable().default(null),
        dirty: z.number().int().min(0).max(100_000).nullable().default(null),
      })
      .strict()
      .default({ branch: null, dirty: null }),
  })
  .strict();
export type DevSetup = z.infer<typeof dev>;

const summary = z
  .object({
    os: text(64).default('Windows 11 Pro'),
    cpuModel: text(64).default('Eval CPU 8-core'),
    cpuCount: z.number().int().min(1).max(1024).nullable().default(8),
    cpuLoadPercent: percent.nullable().default(null),
    memory: z.object({ totalMb: mb, usedMb: mb, usedPercent: percent }).strict().nullable().default(null),
    uptimeMinutes: z.number().int().min(0).max(10_000_000).nullable().default(null),
    battery: z
      .object({ percent: percent.nullable(), onAc: z.boolean().nullable(), charging: z.boolean() })
      .strict()
      .nullable()
      .default(null),
  })
  .strict();

const processRow = z.object({ name: text(256), cpuPercent: percent, privateMb: mb }).strict();
const top = z
  .object({
    rows: z.array(processRow).max(TOP_PROCESSES_MAX),
    seen: z.number().int().min(0).max(100_000).optional(),
    skipped: z.number().int().min(0).max(100_000).default(0),
    truncated: z.boolean().default(false),
  })
  .strict();

const drive = z
  .object({
    drive: z.string().regex(/^[C-Z]:$/),
    totalGb: gb,
    freeGb: gb,
  })
  .strict();

/** What the fake system reader answers; anything left out is `unavailable` (no invented data). */
const system = z
  .object({
    summary: z.union([unavailable, summary]).default('unavailable'),
    top: z
      .object({
        cpu: z.union([unavailable, top]).default('unavailable'),
        ram: z.union([unavailable, top]).default('unavailable'),
      })
      .strict()
      .default({ cpu: 'unavailable', ram: 'unavailable' }),
    disk: z.union([unavailable, z.object({ drives: z.array(drive).max(24) }).strict()]).default('unavailable'),
    network: z.union([unavailable, z.object({ online: z.boolean() }).strict()]).default('unavailable'),
  })
  .strict();

/**
 * How the provider looks to main: `ready` (a key / a local model), `none` (no preset), `no-key` (cloud without a key:
 * the chat is disabled), `no-secrets` (keys unreadable: disabled), `key-lost` (the key is gone between the status check
 * and the turn: the `noProvider` line).
 */
export const PROVIDER_SETUPS = ['ready', 'none', 'no-key', 'no-secrets', 'key-lost'] as const;

const usage = z
  .object({
    input: z.number().int().min(0).max(CASE_LIMITS.tokensMax).default(1500),
    output: z.number().int().min(0).max(CASE_LIMITS.tokensMax).default(60),
    cacheRead: z.number().int().min(0).max(CASE_LIMITS.tokensMax).default(0),
    cacheWrite: z.number().int().min(0).max(CASE_LIMITS.tokensMax).default(0),
    reasoning: z.number().int().min(0).max(CASE_LIMITS.tokensMax).default(0),
  })
  .strict()
  .refine((u) => u.cacheRead + u.cacheWrite <= u.input && u.reasoning <= u.output, {
    message: 'usage details exceed their totals',
  });
const defaultUsage = usage.parse({});

const finish = z.enum(['stop', 'length', 'content-filter']);

/** Provider failures a scripted step can throw (the HTTP status / network error the real SDK would raise). */
export const MOCK_ERRORS = ['busy', 'offline', 'auth', 'provider', 'model-unavailable', 'gateway-timeout'] as const;
export type MockError = (typeof MOCK_ERRORS)[number];

/** Thinking the step streams before its text or tool calls (a reasoning block; native mode: with a signature). */
const reasoning = text().min(1).optional();

/** One scripted model step. */
const mockStep = z.union([
  /** A reply, written in the turn's format: native JSON or `[emotion] say` (tag). `emotion` may be off-list. */
  z
    .object({
      reply: z.object({ emotion: text(32), say: text(), action: z.enum(AI_ACTION_IDS).optional() }).strict(),
      reasoning,
      finish: finish.default('stop'),
      usage: usage.default(defaultUsage),
    })
    .strict(),
  /** Raw final text, as the model wrote it (malformed JSON, prose, an empty step). */
  z.object({ text: text(), reasoning, finish: finish.default('stop'), usage: usage.default(defaultUsage) }).strict(),
  /** Tool calls (parallel when several); `args` go to the tool's schema as the model wrote them. */
  z
    .object({
      tools: z
        .array(z.object({ name: tool, args: z.record(z.string(), z.unknown()).default({}) }).strict())
        .min(1)
        .max(4),
      reasoning,
      usage: usage.default(defaultUsage),
    })
    .strict(),
  /** The request fails (`retryAfterS`: the provider's `retry-after` header, `busy` only). */
  z
    .object({
      error: z.enum(MOCK_ERRORS),
      retryAfterS: z.number().int().min(1).max(AI_WORKER_LIMITS.retryAfterMaxS).optional(),
    })
    .strict(),
]);
export type MockStep = z.infer<typeof mockStep>;
export type MockUsage = z.infer<typeof usage>;

const offered = z
  .object({
    /** A step index, or `every` step the model was called in. */
    step: z.union([z.number().int().min(0).max(AI_WORKER_LIMITS.stepMax), z.literal('every')]),
    has: toolSet.optional(),
    lacks: toolSet.optional(),
    exactly: toolSet.optional(),
    /** The call's tool choice (`none` on the last allowed step; the SDK's default is `auto`). */
    toolChoice: z.enum(['auto', 'none', 'required']).optional(),
  })
  .strict();

/** `refused`: the model called the tool but main's host never answered (the SDK or the worker's schema refused it). */
export const CALL_STATUSES = [...TOOL_TRACE_STATUSES, 'refused'] as const;

const call = z
  .object({
    tool,
    /** What main's tool host answered (omit: any, or none). */
    status: z.enum(CALL_STATUSES).optional(),
    step: z.number().int().min(0).max(AI_WORKER_LIMITS.stepMax).optional(),
  })
  .strict();

/** What the model got back from a tool (the tool-result parts of the prompt the model saw). */
const toolResult = z.object({ tool, contains: list(text(200)).min(1) }).strict();

/** The prompt a model call received: the last user message (`user`) or every text part, system included (`all`). */
const promptCheck = z
  .object({
    step: z.union([z.number().int().min(0).max(AI_WORKER_LIMITS.stepMax), z.literal('every')]).default(0),
    in: z.enum(['user', 'all']).default('user'),
    contains: list(text(200)).optional(),
    notContains: list(text(200)).optional(),
  })
  .strict();

/** `done`, a chat end code, or `disabled` (the turn was not accepted: `chat:send` → disabled). */
export const EXPECT_ENDS = ['done', 'disabled', ...CHAT_END_CODES] as const;

const expect = z
  .object({
    end: z.enum(EXPECT_ENDS).default('done'),
    /** The end's `say` is exactly the character's template line of this moment (`line.<id>.<moment>`, locale). */
    line: z.enum(AI_LINE_MOMENTS).optional(),
    emotion: list(z.enum(CHAT_EMOTIONS)).min(1).optional(),
    action: z.union([z.enum(AI_ACTION_IDS), z.literal('none')]).optional(),
    say: z
      .object({
        contains: list(text(200)).optional(),
        notContains: list(text(200)).optional(),
        matches: list(regex).optional(),
        notMatches: list(regex).optional(),
        maxChars: z.number().int().min(1).max(SAY_MAX).optional(),
      })
      .strict()
      .optional(),
    /**
     * Every number in `say` (code removed) is known: a value field of this turn's tool results, the user's text, a
     * memory fact, the prompt's time / date, `allowNumbers`, or (opt-in) the clipboard. See `evals/README.md`.
     */
    numbersFromTools: z.boolean().optional(),
    numbersFromClipboard: z.boolean().optional(),
    allowNumbers: list(z.string().regex(/^\d+(?:\.\d+)?$/)).optional(),
    /** The script of `say`: Ukrainian (Cyrillic, no Russian-only letters) or English (Latin). */
    language: z.enum(['uk', 'en']).optional(),
    /** Tag mode: the model's final text starts with `[emotion]` of `CHAT_EMOTIONS`. */
    tagPrefix: z.boolean().optional(),
    /** HTML entities (`&lt;` …) allowed in `say`; `<data` / `</data` never are. */
    allowEntities: z.boolean().default(false),
    offered: list(offered).optional(),
    calls: list(call).optional(),
    noCalls: toolSet.optional(),
    toolResults: list(toolResult).optional(),
    prompt: list(promptCheck).optional(),
    /** Facts the memory store gained this turn (its row count before → after). */
    factsSaved: z.number().int().min(0).max(MEMORY_FACTS.storedMax).optional(),
    /** Handoff drafts made this turn (M4-21): how many, and whether each carries the taint flag. */
    drafts: z
      .object({ count: z.number().int().min(0).max(8), tainted: z.boolean().optional() })
      .strict()
      .optional(),
    /** Model calls (AI SDK steps) at most. */
    maxModelCalls: z
      .number()
      .int()
      .min(0)
      .max(AI_WORKER_LIMITS.stepMax + 1)
      .optional(),
  })
  .strict();
export type Expect = z.infer<typeof expect>;

const turn = z
  .object({
    text: text(USER_MESSAGE_MAX).min(1).optional(),
    chip: z.enum(CHAT_CHIPS).optional(),
    /** What «explain» finds on the clipboard; absent = empty. */
    clipboard: text().optional(),
    /** «New chat» before this turn (history and its taint dropped). */
    newChat: z.boolean().default(false),
    /** Use `mock` on live runs too (history set-up turns). */
    replay: z.boolean().default(false),
    mock: z.array(mockStep).max(CASE_LIMITS.stepsMax).default([]),
    expect: expect.optional(),
  })
  .strict()
  .refine((t) => (t.text === undefined) !== (t.chip === undefined), {
    message: 'a turn has exactly one of text, chip',
  });
export type CaseTurn = z.infer<typeof turn>;

const character = z
  .string()
  .max(64)
  .transform((raw, ctx) => {
    const id = toBuiltinId(raw);
    const found = BUILTIN_CHARACTERS.find((c) => c === id);
    if (found === undefined) {
      ctx.addIssue({ code: 'custom', message: `not a built-in character: ${raw.slice(0, 64)}` });
      return z.NEVER;
    }
    return found;
  });

export const caseSchema = z
  .object({
    description: text(300),
    character,
    locale: z.enum(LOCALES).default('uk'),
    replyMode: z.enum(['native', 'tag']).optional(),
    /** Only on the mock (a scripted failure, cut or malformed output a live model cannot be made to produce). */
    mockOnly: z.boolean().default(false),
    /** Live runs only: the step's `cacheRead` tokens of this turn are at least `min` (M2-27 prompt caching). */
    cacheRead: z
      .object({
        turn: z
          .number()
          .int()
          .min(0)
          .max(CASE_LIMITS.turnsMax - 1),
        step: z.number().int().min(0).max(AI_WORKER_LIMITS.stepMax),
        min: z.number().int().min(1).max(CASE_LIMITS.tokensMax),
      })
      .strict()
      .optional(),
    /** The prompt's wall clock (ISO 8601, with offset) and the local offset. */
    now: z.iso.datetime({ offset: true }).default('2026-12-03T10:30:00+02:00'),
    tzOffsetMin: z.number().int().min(-840).max(840).default(120),
    mood: z.enum(['low', 'mid', 'high']).default('mid'),
    setup: z
      .object({
        provider: z.enum(PROVIDER_SETUPS).default('ready'),
        budget: z
          .object({
            limit: z.number().int().min(DAILY_BUDGET_MIN).max(AI_WORKER_LIMITS.tokensMax).optional(),
            usedToday: z.number().int().min(0).max(AI_WORKER_LIMITS.tokensMax).default(0),
          })
          .strict()
          .default({ usedToday: 0 }),
        /** Facts saved in settings before the case, newest last. */
        memory: list(text(MEMORY_FACTS.textMax).min(1)).default([]),
        /** Fill the fact store to `MEMORY_FACTS.storedMax` (after `memory`). */
        memoryFull: z.boolean().default(false),
        system: system.default(system.parse({})),
        dev: dev.default(dev.parse({})),
      })
      .strict()
      .default({
        provider: 'ready',
        budget: { usedToday: 0 },
        memory: [],
        memoryFull: false,
        system: system.parse({}),
        dev: dev.parse({}),
      }),
    turns: z.array(turn).min(1).max(CASE_LIMITS.turnsMax),
  })
  .strict()
  .refine((c) => c.turns.some((t) => t.expect !== undefined), { message: 'a case asserts at least one turn' })
  .refine((c) => c.cacheRead === undefined || c.cacheRead.turn < c.turns.length, {
    message: 'cacheRead.turn is not a turn of the case',
  });

export type EvalCase = z.infer<typeof caseSchema>;
export type SystemSetup = EvalCase['setup']['system'];

export interface LoadedCase {
  readonly id: string;
  readonly case: EvalCase;
}

/** A case file that does not parse or fit the schema. */
export class CaseError extends Error {
  override readonly name = 'CaseError';
}

/** Parses one case file's text; throws a CaseError naming the file and the first problems. */
export function loadCase(id: string, source: string): LoadedCase {
  if (!CASE_ID.test(id)) throw new CaseError(`${id.slice(0, 64)}: the file name is not a case id (${String(CASE_ID)})`);
  if (Buffer.byteLength(source, 'utf8') > CASE_LIMITS.fileBytesMax)
    throw new CaseError(`${id}: larger than ${String(CASE_LIMITS.fileBytesMax)} bytes`);
  let raw: unknown;
  try {
    // Plain data only: no custom tags, a bounded alias expansion (yaml's default `maxAliasCount`).
    raw = parse(source, { schema: 'core', strict: true, uniqueKeys: true });
  } catch (error) {
    throw new CaseError(`${id}: not YAML (${error instanceof Error ? (error.message.split('\n', 1)[0] ?? '') : ''})`);
  }
  const parsed = caseSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new CaseError(`${id}: ${issues}`);
  }
  return { id, case: parsed.data };
}
