// The AI service's turn runner (plan M2 Design → AI worker `service.ts`, M2-16; ADR 003, ADR 013 §3 / D-43, ADR 017):
// one chat turn = one AI SDK `streamText` tool loop, in the `ai-worker` utility process. Electron-free (tests and
// `tools/eval.ts` drive it with a mock model).
// - Provider: built per turn from the turn's own fields and its key, taken once (`TurnRun.takeKey`) and handed to
//   `buildModel` (M2-14); nothing here keeps it, and nothing is cached across turns.
// - Prompt: `toModelPrompt` (M2-15): tools → `instructions` (base rules + persona, byte-stable per conversation, its
//   own `cacheControl` breakpoint) → history → the latest user message (state, memory, data blocks).
// - Tools: the turn's built-in tools, each a proxy — the model's call goes to main as `tool-call{callId, step, name,
//   args}` and the turn waits for main's `tool-result`, whose text (a result, a fixed text or the generic denial)
//   goes to the model as the tool's output whatever `ok` says. `step` = the AI SDK step index (D-43): `prepareStep`
//   runs before each step and records its number; the step's tool calls run after it and before the next one. The
//   call id on the port is the runner's own (`c<n>`), never the provider's. Args the tool's schema refuses never reach
//   main: the model gets the same generic denial (the schema still goes to the model as the tool's input schema).
// - Each step (`prepareStep`): `activeTools = toolsAfter(taintAfterStep(turn.taint, built-in calls of completed
//   steps))` ∩ the turn's tools (D-43: an untrusted result takes `remember_fact` away for the rest of the turn; main's
//   `tainted-memory` deny is the backstop), `maxOutputTokens = STEP_OUTPUT_TOKENS_MAX`; the last allowed step
//   (`maxSteps − 1`) sets `toolChoice: 'none'` so the loop ends in an answer. `stopWhen` = `isStepCount(maxSteps)`.
//   Cache consequence (decided here, plan M2-16): narrowing the tool list mid-turn changes the request's first block
//   (tools), so the next step misses Anthropic's cache and writes it again — accepted: it happens only in an untainted
//   turn whose step called an untrusted tool (≈ 2–4k tokens at the 1.25× write price, < $0.001 on Haiku), and the
//   model never seeing `remember_fact` beside untrusted text is worth more than that. Tool order is fixed
//   (`BUILTIN_TOOLS` order), so an unchanged list stays byte-identical across steps and turns.
// - Output: native mode asks for `replySchema` (`Output.object`); tag mode for `[emotion] text`. The runner parses the
//   final step's text itself: native → JSON, else a repaired partial JSON (`finishReason: 'length'` cut), else the tag
//   form (the model ignored the format); `toSafeReply` makes any of these safe. No text left → `provider`.
//   An Anthropic refusal (`stop_reason: refusal` → `finishReason: 'content-filter'`) degrades the same way.
// - Streaming: `emotion` once the reply's emotion is known, then `delta`s of `say` while it only grows; a later step
//   whose `say` does not extend what was streamed streams nothing more (`done.reply` is authoritative; coalescing to
//   `STREAM_COALESCE_HZ` is main's, M2-18). `usage{step}` after each step (main counts the budget and the cost, and
//   closes the step for its tool host).
// - Limits: `maxRetries: PROVIDER_MAX_RETRIES`, the turn's signal (main's `abort`) plus a whole-turn timeout
//   (`TURN_TIMEOUT_MS`) as the `abortSignal`; an abort also ends a pending tool wait.
// - Cache measurement (M2-27, live, owner-approved): `usage.cacheWriteTokens` / `cacheReadTokens` are Anthropic's
//   `cache_creation_input_tokens` / `cache_read_input_tokens` per step. Two first turns of two NEW conversations with
//   the same character, locale and preset, < 5 min apart: the second's step-0 `cacheReadTokens` = the stable prefix
//   (tools + instructions, read at the system breakpoint) → `STABLE_PREFIX_TOKENS_EST`. Both 0 on both turns = the
//   prefix is below the model's minimum cacheable length (nothing caches; note it in CONTEXT, consider `cache: false`).
// - Failures: codes only, through `failureOfError` (status / network / abort mapping, M2-14); an SDK message or body
//   never leaves this module.
import {
  isStepCount,
  jsonSchema,
  Output,
  parsePartialJson,
  streamText,
  tool,
  zodSchema,
  type Tool,
  type ToolSet,
} from 'ai';
import type { z } from 'zod';
import {
  BUILTIN_TOOLS,
  PROVIDER_MAX_RETRIES,
  SAY_MAX,
  STEP_OUTPUT_TOKENS_MAX,
  TURN_TIMEOUT_MS,
  type BuiltinToolId,
  type TurnFailure,
} from '../../content/ai.ts';
import { PROVIDER_PRESETS } from '../../content/providers.ts';
import { taintAfterStep, toolsAfter } from '../../core/ai/turn.ts';
import { isLoopbackDestination } from '../../shared/ai-worker.ts';
import { fromSdkUsage } from '../../shared/cost.ts';
import { parseTagReply, replySchema, toSafeReply, type Reply } from '../../shared/reply.ts';
import { BUILTIN_TOOL_ARGS, BUILTIN_TOOL_DESCRIPTIONS } from '../../shared/tools.ts';
import { toModelPrompt } from './model-prompt.ts';
import { buildModel, failureOfError, type BuiltModel, type FailureContext, type ProviderRequest } from './providers.ts';
import type { ToolResult, TurnOutcome, TurnRun, TurnRunner } from './worker.ts';

/**
 * The generic denial main answers (`ai-host/tools.ts`); the model reads the same text for args its schema refuses.
 * Model-facing, fixed.
 */
export const TOOL_DENIED_TEXT = 'denied: this tool call is not allowed now; do not retry it; answer without it';

export interface TurnRunnerDeps {
  /** The provider for one turn; tests pass a mock model. Default: `buildModel` (M2-14). */
  readonly build?: (request: ProviderRequest, key: string | undefined) => BuiltModel;
  /** Whole-turn timeout, ms. Default: `TURN_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

type ReplyMode = 'native' | 'tag';

/** The tag-mode emotion is known once the text holds `]`, or does not open with `[` (then it is `neutral`). */
const TAG_PENDING = /^\s*\[[^\]\n]{0,32}$/;

/** What streamed so far and what the latest step says. */
interface StreamState {
  /** The emotion last emitted. */
  emotion: string | undefined;
  /** The `say` text emitted as deltas so far (≤ `SAY_MAX`). */
  said: string;
}

/** The reply a step's text holds so far, or undefined while its emotion is not known yet. */
async function partialReply(text: string, mode: ReplyMode): Promise<Reply | undefined> {
  if (mode === 'tag') return TAG_PENDING.test(text) ? undefined : parseTagReply(text);
  const { value } = await parsePartialJson(text);
  // `say` follows `emotion` in the schema's order: once `say` has started, the emotion is complete.
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !('say' in value)) return undefined;
  return toSafeReply(value);
}

/** The final step's text → a safe reply: JSON, a repaired cut JSON, then the tag form; undefined when nothing is left. */
async function finalReply(text: string, mode: ReplyMode): Promise<Reply | undefined> {
  if (mode === 'tag') return parseTagReply(text);
  try {
    const whole = toSafeReply(JSON.parse(text));
    if (whole !== undefined) return whole;
  } catch {
    // Not whole JSON: a cut (`length`) or a model that ignored the format.
  }
  const { value, state } = await parsePartialJson(text);
  if (state === 'repaired-parse' || state === 'successful-parse') {
    const repaired = toSafeReply(value);
    if (repaired !== undefined) return repaired;
  }
  return parseTagReply(text);
}

/** A tool's input schema for the model: the tool's JSON schema; validation is the proxy's (so a refusal is the denial). */
function inputSchemaOf(name: BuiltinToolId) {
  const args: z.ZodType = BUILTIN_TOOL_ARGS[name];
  const schema = zodSchema(args);
  return jsonSchema(() => schema.jsonSchema, { validate: (value) => ({ success: true, value }) });
}

export function createTurnRunner(deps: TurnRunnerDeps = {}): TurnRunner {
  const build = deps.build ?? ((request, key) => buildModel(request, key));
  const timeoutMs = deps.timeoutMs ?? TURN_TIMEOUT_MS;

  return (run) => {
    /** Tool calls waiting for main's `tool-result`, by the runner's call id. */
    const pending = new Map<string, (text: string) => void>();
    const ended = runTurn(run, { build, timeoutMs, pending });
    return {
      ended,
      toolResult: (result: ToolResult) => {
        const resolve = pending.get(result.callId);
        if (resolve === undefined) return;
        pending.delete(result.callId);
        resolve(result.text);
      },
    };
  };
}

interface RunContext {
  readonly build: NonNullable<TurnRunnerDeps['build']>;
  readonly timeoutMs: number;
  readonly pending: Map<string, (text: string) => void>;
}

const stopped = (code: TurnFailure): TurnOutcome => ({ kind: 'stopped', code });

async function runTurn(run: TurnRun, { build, timeoutMs, pending }: RunContext): Promise<TurnOutcome> {
  const { turn } = run;
  const request: ProviderRequest = {
    preset: turn.preset,
    modelId: turn.modelId,
    baseUrl: turn.baseUrl,
    tools: turn.tools,
  };
  // The key is taken once and goes straight into the per-turn provider; no variable here outlives this call.
  const built = build(request, run.takeKey());
  if (!built.ok) return stopped(built.code);
  const where: FailureContext = {
    cloud: PROVIDER_PRESETS[turn.preset].kind === 'cloud',
    local: turn.baseUrl !== undefined && isLoopbackDestination(turn.baseUrl),
  };
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([run.signal, timeout]);
  // An abort or the timeout also ends a tool call still waiting for main.
  const endWaits = (): void => {
    for (const resolve of pending.values()) resolve(TOOL_DENIED_TEXT);
    pending.clear();
  };
  signal.addEventListener('abort', endWaits, { once: true });

  let step = 0;
  let calls = 0;
  const callMain = (name: BuiltinToolId, input: unknown): Promise<string> => {
    const args = BUILTIN_TOOL_ARGS[name].safeParse(input);
    if (!args.success || signal.aborted) return Promise.resolve(TOOL_DENIED_TEXT);
    calls += 1;
    const callId = `c${String(calls)}`;
    return new Promise<string>((resolve) => {
      pending.set(callId, resolve);
      // `args` was parsed by `name`'s own schema, so `{name, args}` is that tool's port variant; TypeScript cannot
      // correlate the two through the generic lookup. The loop checks the pair against the port contract again.
      run.emit({ type: 'tool-call', callId, step, name, args: args.data } as Parameters<TurnRun['emit']>[0]);
    });
  };

  const tools: Partial<Record<BuiltinToolId, Tool<unknown, string>>> = {};
  for (const name of BUILTIN_TOOLS) {
    if (!turn.tools.includes(name)) continue;
    tools[name] = tool({
      description: BUILTIN_TOOL_DESCRIPTIONS[name],
      inputSchema: inputSchemaOf(name),
      execute: (input: unknown) => callMain(name, input),
    });
  }
  const toolSet: ToolSet = tools;
  const offered = BUILTIN_TOOLS.filter((name) => turn.tools.includes(name));
  const mode: ReplyMode = built.structured;
  const { instructions, messages } = toModelPrompt({ system: turn.system, messages: turn.messages });

  const streamed: StreamState = { emotion: undefined, said: '' };
  let stepIndex = -1;
  let stepText = '';
  let failure: unknown;
  let failed = false;

  const preview = async (): Promise<void> => {
    const reply = await partialReply(stepText, mode);
    if (reply === undefined) return;
    if (reply.emotion !== streamed.emotion) {
      streamed.emotion = reply.emotion;
      run.emit({ type: 'emotion', emotion: reply.emotion });
    }
    // Only a growing `say` streams; `capSay`'s ellipsis (over `SAY_MAX`) is left to `done`.
    if (!reply.say.startsWith(streamed.said) || reply.say.length > SAY_MAX - 1) return;
    const delta = reply.say.slice(streamed.said.length);
    if (delta === '') return;
    streamed.said = reply.say;
    run.emit({ type: 'delta', text: delta });
  };

  try {
    const result = streamText({
      model: built.model,
      instructions,
      messages,
      tools: toolSet,
      toolOrder: offered,
      activeTools: offered,
      ...(mode === 'native' ? { output: Output.object({ schema: replySchema }) } : {}),
      stopWhen: isStepCount(turn.maxSteps),
      maxRetries: PROVIDER_MAX_RETRIES,
      abortSignal: signal,
      prepareStep: ({ stepNumber, steps }) => {
        step = stepNumber;
        const completed = steps.flatMap((s) =>
          s.toolCalls.flatMap((c) => offered.filter((name) => name === c.toolName)),
        );
        const allowed = toolsAfter(taintAfterStep(turn.taint, completed));
        const last = stepNumber >= turn.maxSteps - 1;
        return {
          activeTools: offered.filter((name) => allowed.includes(name)),
          maxOutputTokens: STEP_OUTPUT_TOKENS_MAX,
          ...(last ? { toolChoice: 'none' as const } : {}),
        };
      },
    });
    for await (const part of result.stream) {
      switch (part.type) {
        case 'start-step':
          stepIndex += 1;
          stepText = '';
          break;
        case 'text-delta':
          stepText += part.text;
          await preview();
          break;
        case 'finish-step':
          run.emit({ type: 'usage', step: Math.max(0, stepIndex), usage: fromSdkUsage(part.usage) });
          break;
        case 'error':
          failed = true;
          failure = part.error;
          break;
        default:
          break;
      }
    }
  } catch (error) {
    failed = true;
    failure = error;
  } finally {
    signal.removeEventListener('abort', endWaits);
    endWaits();
  }
  if (signal.aborted) return stopped('timeout');
  if (failed) return stopped(failureOfError(failure, where, signal));
  const reply = await finalReply(stepText, mode);
  return reply === undefined ? stopped('provider') : { kind: 'done', reply };
}
