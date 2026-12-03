// The eval's model side (plan M2-25): a scripted AI SDK mock model (`ai/test` `MockLanguageModelV4`) that plays a case
// turn's `mock` steps, and a recorder that sees every model call exactly as it leaves the app's call guard
// (`providers.ts` `buildModel`, through its `inner` seam): the tools offered, the tool choice, the text written, the
// tool calls made. The same recorder wraps a live provider's model, so mock and live runs observe the same things.
import { APICallError, wrapLanguageModel, type LanguageModelMiddleware } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { ModelInstance } from '../../src/main/ai/providers.ts';
import type { MockStep, MockUsage } from './eval-case.ts';

type StreamOptions = Parameters<NonNullable<LanguageModelMiddleware['wrapStream']>>[0];
type StreamResult = Awaited<ReturnType<StreamOptions['doStream']>>;
type StreamPart = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;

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
      };
      calls.push(call);
      const result = await doStream();
      const tee = new TransformStream<StreamPart, StreamPart>({
        transform(part, controller) {
          if (part.type === 'text-delta') call.text += part.delta;
          else if (part.type === 'tool-call') call.toolCalls.push({ name: part.toolName, input: part.input });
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

function textParts(text: string, finish: 'stop' | 'length' | 'content-filter', usage: MockUsage): StreamPart[] {
  const parts: StreamPart[] = [{ type: 'stream-start', warnings: [] }];
  if (text !== '') {
    parts.push({ type: 'text-start', id: 't' });
    for (let i = 0; i < text.length; i += DELTA_CHARS) {
      parts.push({ type: 'text-delta', id: 't', delta: text.slice(i, i + DELTA_CHARS) });
    }
    parts.push({ type: 'text-end', id: 't' });
  }
  parts.push(finishPart(finish, usage));
  return parts;
}

const STATUS: Record<
  Exclude<MockStep extends infer S ? (S extends { error: infer E } ? E : never) : never, 'offline'>,
  number
> = {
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

function partsOf(step: MockStep, mode: 'native' | 'tag'): StreamPart[] {
  if ('reply' in step) return textParts(replyText(step.reply, mode), step.finish, step.usage);
  if ('text' in step) return textParts(step.text, step.finish, step.usage);
  if ('tools' in step) {
    return [
      { type: 'stream-start', warnings: [] },
      ...step.tools.map((t, i): StreamPart => ({
        type: 'tool-call',
        toolCallId: `eval_${String(i)}`,
        toolName: t.name,
        input: JSON.stringify(t.args),
      })),
      finishPart('tool-calls', step.usage),
    ];
  }
  return [];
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
      const parts = partsOf(step, mode);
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
