// The eval's model side (plan M2-25): a scripted AI SDK mock model (`ai/test` `MockLanguageModelV4`) that plays a case
// turn's `mock` steps, and a recorder that sees every model call exactly as it leaves the app's call guard
// (`providers.ts` `buildModel`, through its `inner` seam): the tools offered, the tool choice, the text written, the
// tool calls made, the reasoning, and the prompt the call got (its last user message, every text part, the tool-result
// parts). The same recorder wraps a live provider's model, so mock and live runs observe the same things.
import { APICallError, wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { ModelInstance } from '../../src/main/ai/providers.ts';
import type { MockError, MockStep, MockUsage } from './eval-case.ts';

type StreamOptions = Parameters<NonNullable<LanguageModelMiddleware['wrapStream']>>[0];
type StreamResult = Awaited<ReturnType<StreamOptions['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;
type CallPrompt = StreamOptions['params']['prompt'];
type ToolOutput = Extract<
  Extract<CallPrompt[number], { role: 'tool' }>['content'][number],
  { type: 'tool-result' }
>['output'];

/** A tool result as the model got it. */
export interface SeenToolResult {
  readonly callId: string;
  readonly tool: string;
  readonly text: string;
}

/** The prompt of one call, as text. */
export interface SeenPrompt {
  /** The text parts of the last user message. */
  readonly user: string;
  /** Every text part (system, user, assistant, reasoning excluded), joined. */
  readonly all: string;
  readonly toolResults: readonly SeenToolResult[];
}

/** One model call as the recorder saw it. */
export interface ModelCall {
  /** Function tools offered to this call, in order. */
  readonly offered: string[];
  /** `none` on the last allowed step (`prepareStep`), else what the SDK sent (usually absent = auto). */
  readonly toolChoice: string | undefined;
  /** The text the model wrote in this call. */
  text: string;
  /** Tool calls the model made in this call (name and raw input). */
  readonly toolCalls: { readonly name: string; readonly input: string }[];
  /** The reasoning the model streamed in this call. */
  reasoning: string;
  /** The call's unified finish reason (`length` = it hit the output cap); undefined when the stream never finished. */
  finishReason: string | undefined;
  readonly prompt: SeenPrompt;
}

function outputText(output: ToolOutput): string {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return output.value;
    default:
      return JSON.stringify(output);
  }
}

/** The prompt of a call as text (what the `prompt` / `toolResults` assertions read). */
export function seenPrompt(prompt: CallPrompt): SeenPrompt {
  const all: string[] = [];
  const toolResults: SeenToolResult[] = [];
  let user = '';
  for (const message of prompt) {
    if (message.role === 'system') {
      all.push(message.content);
      continue;
    }
    const texts: string[] = [];
    for (const part of message.content) {
      if (part.type === 'text') texts.push(part.text);
      else if (part.type === 'tool-result')
        toolResults.push({ callId: part.toolCallId, tool: part.toolName, text: outputText(part.output) });
    }
    all.push(...texts);
    if (message.role === 'user') user = texts.join('\n');
  }
  return { user, all: all.join('\n'), toolResults };
}

/** A recorder of model calls, as a middleware: wrap the model the call guard wraps. */
export function createRecorder(): {
  readonly calls: ModelCall[];
  readonly wrap: (model: ModelInstance) => ModelInstance;
} {
  const calls: ModelCall[] = [];
  const middleware: LanguageModelMiddleware = {
    specificationVersion: 'v4',
    wrapStream: async ({ doStream, params }) => {
      const call: ModelCall = {
        offered: (params.tools ?? []).map((t) => (t.type === 'function' ? t.name : `provider:${t.id}`)),
        toolChoice: params.toolChoice?.type,
        text: '',
        toolCalls: [],
        reasoning: '',
        finishReason: undefined,
        prompt: seenPrompt(params.prompt),
      };
      calls.push(call);
      const result = await doStream();
      const tee = new TransformStream<StreamPart, StreamPart>({
        transform(part, controller) {
          if (part.type === 'text-delta') call.text += part.delta;
          else if (part.type === 'reasoning-delta') call.reasoning += part.delta;
          else if (part.type === 'tool-call') call.toolCalls.push({ name: part.toolName, input: part.input });
          else if (part.type === 'finish') call.finishReason = part.finishReason.unified;
          controller.enqueue(part);
        },
      });
      return { ...result, stream: result.stream.pipeThrough(tee) };
    },
  };
  return { calls, wrap: (model) => wrapLanguageModel({ model, middleware }) };
}

/** The reply as the model would write it in the turn's format. */
export function replyText(
  reply: { emotion: string; say: string; action?: string | undefined },
  mode: 'native' | 'tag',
): string {
  if (mode === 'tag') return `[${reply.emotion}] ${reply.say}`;
  return JSON.stringify(reply.action === undefined ? { emotion: reply.emotion, say: reply.say } : reply);
}

function finishPart(unified: 'stop' | 'length' | 'content-filter' | 'tool-calls', usage: MockUsage): StreamPart {
  return {
    type: 'finish',
    usage: {
      inputTokens: {
        total: usage.input,
        noCache: usage.input - usage.cacheRead - usage.cacheWrite,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
      },
      outputTokens: { total: usage.output, text: usage.output - usage.reasoning, reasoning: usage.reasoning },
    },
    finishReason: { unified, raw: undefined },
  };
}

/** Text deltas of a few characters each, as a provider streams them. */
const DELTA_CHARS = 9;

/** The signature a scripted thinking block carries in native mode (Anthropic echoes it back on the next step). */
const MOCK_SIGNATURE = 'eval-signature';

const deltas = (text: string): string[] => {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += DELTA_CHARS) out.push(text.slice(i, i + DELTA_CHARS));
  return out;
};

/**
 * A reasoning block, as the provider streams it. Native mode is the Anthropic preset: its thinking block ends with a
 * `signature` in the provider metadata, which the SDK echoes on the next step's prompt (the call guard's echo rule).
 */
function reasoningParts(reasoning: string | undefined, mode: 'native' | 'tag'): StreamPart[] {
  if (reasoning === undefined) return [];
  return [
    { type: 'reasoning-start', id: 'r' },
    ...deltas(reasoning).map((delta): StreamPart => ({ type: 'reasoning-delta', id: 'r', delta })),
    mode === 'native'
      ? { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature: MOCK_SIGNATURE } } }
      : { type: 'reasoning-end', id: 'r' },
  ];
}

function textParts(text: string, finish: 'stop' | 'length' | 'content-filter', usage: MockUsage): StreamPart[] {
  const parts: StreamPart[] = [];
  if (text !== '') {
    parts.push({ type: 'text-start', id: 't' });
    for (const delta of deltas(text)) parts.push({ type: 'text-delta', id: 't', delta });
    parts.push({ type: 'text-end', id: 't' });
  }
  parts.push(finishPart(finish, usage));
  return parts;
}

const STATUS: Record<Exclude<MockError, 'offline'>, number> = {
  busy: 429,
  auth: 401,
  provider: 500,
  'model-unavailable': 404,
  'gateway-timeout': 504,
};

/** The error the real SDK raises for a scripted failure. */
function failureOf(step: Extract<MockStep, { error: unknown }>): Error {
  if (step.error === 'offline') return new TypeError('fetch failed');
  return new APICallError({
    message: `eval: scripted ${step.error}`,
    url: 'https://eval.invalid/v1/messages',
    requestBodyValues: {},
    statusCode: STATUS[step.error],
    ...(step.retryAfterS === undefined ? {} : { responseHeaders: { 'retry-after': String(step.retryAfterS) } }),
    isRetryable: false,
  });
}

type PlayedStep = Exclude<MockStep, { error: unknown }>;

function bodyOf(step: PlayedStep, mode: 'native' | 'tag', call: number): StreamPart[] {
  if ('reply' in step) return textParts(replyText(step.reply, mode), step.finish, step.usage);
  if ('text' in step) return textParts(step.text, step.finish, step.usage);
  if ('tools' in step) {
    return [
      ...step.tools.map((t, i): StreamPart => ({
        type: 'tool-call',
        // Unique within the turn, as a provider's ids are (call N, tool i).
        toolCallId: `eval_${String(call)}_${String(i)}`,
        toolName: t.name,
        input: JSON.stringify(t.args),
      })),
      finishPart('tool-calls', step.usage),
    ];
  }
  const never: never = step;
  return never;
}

function partsOf(step: PlayedStep, mode: 'native' | 'tag', call: number): StreamPart[] {
  return [{ type: 'stream-start', warnings: [] }, ...reasoningParts(step.reasoning, mode), ...bodyOf(step, mode, call)];
}

/** The scripted model of one turn: call N plays step N; a call past the script fails (reported by the harness). */
export function scriptedModel(
  steps: readonly MockStep[],
  mode: 'native' | 'tag',
  onExhausted: (call: number) => void,
): ModelInstance {
  let call = 0;
  return new MockLanguageModelV4({
    provider: 'pixmates-eval',
    modelId: 'scripted',
    doStream: () => {
      const index = call;
      call += 1;
      const step = steps[index];
      if (step === undefined) {
        onExhausted(index);
        return Promise.reject(new Error(`eval: the mock script has no step ${String(index)}`));
      }
      if ('error' in step) return Promise.reject(failureOf(step));
      const parts = partsOf(step, mode, index);
      return Promise.resolve({
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      });
    },
  });
}
