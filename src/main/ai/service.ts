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
//   runs before each step, records its number and posts `step-start{step}`; the step's tool calls run after it and
//   before the next one. The same recorded number labels the step's `usage{step}` (one source for both labels). The call id on the port is
//   the runner's own (`c<n>`), never the provider's. Args the tool's schema refuses never reach main: the model gets
//   the same generic denial (`TOOL_DENIED_TEXT`; the schema still goes to the model as the tool's input schema).
// - Each step (`prepareStep`): `activeTools = toolsAfter(taintAfterStep(turn.taint, built-in calls of completed
//   steps), the turn's tools)` (D-43: an untrusted result takes `remember_fact` away for the rest of the turn; main's
//   `tainted-memory` deny is the backstop), `maxOutputTokens = STEP_OUTPUT_TOKENS_MAX`; the last allowed step
//   (`maxSteps − 1`) sets `toolChoice: 'none'` so the loop ends in an answer. `stopWhen` = `isStepCount(maxSteps)`.
//   Cache consequence (decided here, plan M2-16): narrowing the tool list mid-turn changes the request's first block
//   (tools), so the next step misses Anthropic's cache and writes it again — accepted: it happens only in an untainted
//   turn whose step called an untrusted tool (≈ 2–4k tokens at the 1.25× write price, < $0.001 on Haiku), and the
//   model never seeing `remember_fact` beside untrusted text is worth more than that. Tool order is fixed
//   (`BUILTIN_TOOLS` order), so an unchanged list stays byte-identical across steps and turns. The last step's
//   `toolChoice: 'none'` likely invalidates the message-level cache as well (the system prefix survives) —
//   unverified, measured in M2-27.
//   Likewise the turn's offered dev tool set (M4-06: gated by the dev features, narrowed in attachment turns) changes
//   the tools block, so toggling it invalidates the cached prefix for that turn — accepted, it is rare.
// - Output: native mode asks for `replySchema` (`Output.object`); tag mode for `[emotion] text`. The runner parses the
//   final step's text itself. Native: one surrounding code fence is stripped; text that opens with `{` is JSON — whole,
//   else repaired (a `length` cut) — and is never shown as text: no `say` in it → `provider`. Other native text is
//   the tag form (the model ignored the format), except under `content-filter` (a refusal written as prose →
//   `provider`, the template line). `toSafeReply` makes any reply safe; `finishReason: 'length'` appends `…`.
// - Streaming: `emotion` goes out only together with a `delta` that extends the shown `say` (so a later step whose
//   `say` does not extend it streams nothing more, and a tag-mode emotion waits for `]` and text); deltas are held
//   while `say` starts with `<`, and a trailing start of `</data>` is held back (a copied `<data …>` wrapper never
//   flashes). `done.reply` is authoritative: the bubble
//   replaces the streamed text with it (M2-18); coalescing to `STREAM_COALESCE_HZ` is main's. `usage{step}` after
//   each step (main counts the budget and the cost, and closes the step for its tool host).
// - Limits: `maxRetries: PROVIDER_MAX_RETRIES`, the turn's signal (main's `abort`) plus a whole-turn timeout
//   (`timeoutMs`, default `TURN_TIMEOUT_MS`) as the `abortSignal`; an abort also ends a pending tool wait. The timer
//   and the listener on the turn's signal are released when the turn ends.
// - Logging: none. `onError` is a no-op (the SDK default `console.error`s the whole error, request body and prompt
//   included; the stream's `error` part already carries it to the failure mapping), and the worker entry turns the
//   SDK's warning logger off (`install-guard.ts`).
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
  type FinishReason,
  type Tool,
  type ToolSet,
} from 'ai';
import type { z } from 'zod';
import type { ChatEmotion } from '../../content/ai-actions.ts';
import {
  BUILTIN_TOOLS,
  PROVIDER_MAX_RETRIES,
  STEP_OUTPUT_TOKENS_MAX,
  TURN_TIMEOUT_MS,
  type BuiltinToolId,
  type TurnFailure,
} from '../../content/ai.ts';
import { PROVIDER_PRESETS } from '../../content/providers.ts';
import { taintAfterStep, toolsAfter } from '../../core/ai/turn.ts';
import { isLoopbackDestination } from '../../shared/ai-worker.ts';
import { fromSdkUsage } from '../../shared/cost.ts';
import {
  isUncutSay,
  markCut,
  parseTagReply,
  replySchema,
  TAG_WORD_MAX,
  toSafeReply,
  type Reply,
} from '../../shared/reply.ts';
import { BUILTIN_TOOL_ARGS, BUILTIN_TOOL_DESCRIPTIONS, TOOL_DENIED_TEXT } from '../../shared/tools.ts';
import { toModelPrompt } from './model-prompt.ts';
import {
  buildModel,
  failureOfError,
  retryAfterOf,
  type BuiltModel,
  type FailureContext,
  type ProviderRequest,
} from './providers.ts';
import type { ToolResult, TurnOutcome, TurnRun, TurnRunner } from './worker.ts';

export interface TurnRunnerDeps {
  /** The provider for one turn; tests pass a mock model. Default: `buildModel` (M2-14). */
  readonly build?: (request: ProviderRequest, key: string | undefined) => BuiltModel;
  /** Whole-turn timeout, ms. Default: `TURN_TIMEOUT_MS`. */
  readonly timeoutMs?: number;
}

type ReplyMode = 'native' | 'tag';

/**
 * The tag-mode emotion is not known while the text is an open `[` with at most a tag's worth of characters (the word
 * plus the spaces `parseTagReply` allows around it).
 */
const TAG_PENDING = new RegExp(String.raw`^\s*\[[^\]\n]{0,${String(TAG_WORD_MAX + 2)}}$`);

/** One surrounding code fence: an opener line (info string a bare word, e.g. `json`), the body, an optional closer. */
const FENCE_OPEN = /^(`{3,}|~{3,})[\w-]*[ \t]*\n/;

/** `text` without one surrounding code fence (a closer may be missing: a cut reply), trimmed. */
function unfence(text: string): string {
  const trimmed = text.trim();
  const open = FENCE_OPEN.exec(trimmed);
  const marker = open?.[1];
  if (open === null || marker === undefined) return trimmed;
  const body = trimmed.slice(open[0].length);
  return body.endsWith(marker) ? body.slice(0, -marker.length).trim() : body.trim();
}

/** A data block's close tag (`main/ai/untrusted.ts`); `toSafeReply` strips it once it is whole at the end of `say`. */
const DATA_CLOSE_TAG = '</data>';

/** `say` without a trailing start of the data close tag (`</d`…), held back until it is whole and stripped. */
function withoutCloseTagStart(say: string): string {
  const at = say.lastIndexOf('<');
  return at >= 0 && DATA_CLOSE_TAG.startsWith(say.slice(at)) ? say.slice(0, at).trimEnd() : say;
}

const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** What streamed so far. */
interface StreamState {
  /** The emotion last emitted. */
  emotion: ChatEmotion | undefined;
  /** The `say` text emitted as deltas so far (< `SAY_MAX`). */
  said: string;
}

/** The reply a step's text holds so far, or undefined while its emotion is not known yet. */
async function partialReply(text: string, mode: ReplyMode): Promise<Reply | undefined> {
  if (mode === 'tag') return TAG_PENDING.test(text) ? undefined : parseTagReply(text);
  const { value } = await parsePartialJson(unfence(text));
  // `say` follows `emotion` in the schema's order: once `say` has started, the emotion is complete.
  if (!isObject(value) || !('say' in value)) return undefined;
  return toSafeReply(value);
}

/** The final step's text → a safe reply (see the header, Output); undefined when nothing can be shown. */
async function finalReply(text: string, mode: ReplyMode, finish: FinishReason | undefined): Promise<Reply | undefined> {
  if (mode === 'tag') return parseTagReply(text);
  const body = unfence(text);
  if (body.startsWith('{')) {
    try {
      const whole: unknown = JSON.parse(body);
      return isObject(whole) ? toSafeReply(whole) : undefined;
    } catch {
      // Not whole JSON: a cut (`length`, a refusal mid-reply).
    }
    const { value, state } = await parsePartialJson(body);
    if ((state === 'repaired-parse' || state === 'successful-parse') && isObject(value)) return toSafeReply(value);
    return undefined;
  }
  // Prose in native mode: the tag fallback, unless it is a refusal (the template line says it in character).
  return finish === 'content-filter' ? undefined : parseTagReply(text);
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
  // The turn's abort or the whole-turn timeout; both released in `finally` (no timer or listener outlives the turn).
  const controller = new AbortController();
  const signal = controller.signal;
  const onRunAbort = (): void => {
    controller.abort(run.signal.reason);
  };
  if (run.signal.aborted) onRunAbort();
  else run.signal.addEventListener('abort', onRunAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException('the turn timed out', 'TimeoutError'));
  }, timeoutMs);
  // An abort or the timeout also ends a tool call still waiting for main.
  const endWaits = (): void => {
    for (const resolve of pending.values()) resolve(TOOL_DENIED_TEXT);
    pending.clear();
  };
  signal.addEventListener('abort', endWaits, { once: true });

  /** The step `prepareStep` opened last: the label of its tool calls. */
  let step = 0;
  /** Steps `prepareStep` opened whose `start-step` part the stream has not reached yet (the SDK may run ahead). */
  const opened: number[] = [];
  /** The step the stream is reading: the label of its `usage`. */
  let streamStep = 0;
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
  let stepText = '';
  let finishReason: FinishReason | undefined;
  let failure: { readonly error: unknown } | undefined;

  // Each text delta re-parses the step's whole text: quadratic, but bounded by the step's `maxOutputTokens`.
  const preview = async (): Promise<void> => {
    const reply = await partialReply(stepText, mode);
    // Only a growing, uncut `say` streams, and not while it may still be a copied `<data …>` wrapper.
    if (reply === undefined || !isUncutSay(reply.say) || reply.say.startsWith('<')) return;
    const shown = withoutCloseTagStart(reply.say);
    if (!shown.startsWith(streamed.said)) return;
    const delta = shown.slice(streamed.said.length);
    if (delta === '') return;
    if (reply.emotion !== streamed.emotion) {
      streamed.emotion = reply.emotion;
      run.emit({ type: 'emotion', emotion: reply.emotion });
    }
    streamed.said = shown;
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
      // The default logs the whole error (request body, prompt) to the console; the `error` part reports it here.
      onError: () => undefined,
      prepareStep: ({ stepNumber, steps }) => {
        step = stepNumber;
        opened.push(stepNumber);
        run.emit({ type: 'step-start', step: stepNumber });
        const completed = steps.flatMap((s) =>
          s.toolCalls.flatMap((c) => offered.filter((name) => name === c.toolName)),
        );
        const last = stepNumber >= turn.maxSteps - 1;
        return {
          activeTools: toolsAfter(taintAfterStep(turn.taint, completed), offered),
          maxOutputTokens: STEP_OUTPUT_TOKENS_MAX,
          ...(last ? { toolChoice: 'none' as const } : {}),
        };
      },
    });
    for await (const part of result.stream) {
      switch (part.type) {
        case 'start-step':
          streamStep = opened.shift() ?? step;
          stepText = '';
          break;
        case 'text-delta':
          stepText += part.text;
          await preview();
          break;
        case 'finish-step':
          finishReason = part.finishReason;
          run.emit({ type: 'usage', step: streamStep, usage: fromSdkUsage(part.usage) });
          break;
        case 'error':
          failure = { error: part.error };
          break;
        default:
          break;
      }
    }
  } catch (error) {
    failure = { error };
  } finally {
    clearTimeout(timer);
    run.signal.removeEventListener('abort', onRunAbort);
    signal.removeEventListener('abort', endWaits);
    endWaits();
  }
  if (signal.aborted) return stopped('timeout');
  if (failure !== undefined) {
    const code = failureOfError(failure.error, where, signal);
    const retryAfterS = code === 'busy' ? retryAfterOf(failure.error) : undefined;
    return retryAfterS === undefined ? stopped(code) : { kind: 'stopped', code, retryAfterS };
  }
  const reply = await finalReply(stepText, mode, finishReason);
  if (reply === undefined) return stopped('provider');
  return finishReason === 'length'
    ? { kind: 'done', reply: { ...reply, say: markCut(reply.say) } }
    : { kind: 'done', reply };
}
