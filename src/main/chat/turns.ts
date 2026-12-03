// The chat's turns in main (plan M2-18; ADR 017 §2; D-43): one request at a time, from a typed message or a chip to the
// worker and back to the bubble. Electron-free: the controller (`controller.ts`) and `index.ts` hand in the stores,
// the worker, the clipboard and the sinks.
// - Planning (`core/ai/turn.ts` `planTurn`), fresh for every request (and again after a disclosure ack — never a replay):
//   provider state from the settings and a decrypted key (never kept past the `turn` message); the clipboard is read
//   ONLY for the «explain» chip (D-39); the prompt (`main/ai/prompt.ts` `assemblePrompt`) with the reply mode of the
//   preset + model and the history of the current conversation, whose kept rows' taints are the `historyTaint`; the
//   budget verdict over the meter's day counter, the day captured once for the whole turn (`unavailable` → blocked for
//   cloud presets); the disclosure by `===` of the stored ack and the turn's destination (loopback needs none).
// - A model turn: a fresh UUID; the tool host (`ai-host/tools.ts`) gets the same tools / taint / step cap; worker
//   stream messages of any other id are stale; `delta`s are capped at `SAY_MAX` per turn and coalesced to
//   `STREAM_COALESCE_HZ`; each `usage{step}` is metered under the turn's day and tells the tool host the step is over;
//   main's own deadline (`TURN_TIMEOUT_MS` + `MAIN_DEADLINE_GRACE_MS`) aborts and recycles a worker that stopped
//   answering. At the end the user row (only the typed / chip text) and the reply are stored with the FINAL taint
//   (`toolHost.endTurn`), and a turn that ended without the usage of the last step it saw start is charged
//   (`chargeUnfinished`).
// - Body: one core `turn` event per phase (thinking → talking with the emotion → done with the action).
// - `ai:test` probes go through the same worker (`probe` / `probe-result`), each with its own deadline.
import {
  CLIPBOARD_MAX,
  HISTORY_ROWS_MAX,
  MAIN_DEADLINE_GRACE_MS,
  PROBE_TIMEOUT_MS,
  SAY_MAX,
  STREAM_COALESCE_HZ,
  TURN_FAILURES,
  TURN_TIMEOUT_MS,
  type TurnFailure,
} from '../../content/ai.ts';
import type { AiActionId } from '../../content/ai-actions.ts';
import { lineCharacterOf, aiLineKey, type AiLineMoment } from '../../content/lines.ts';
import { PROVIDER_PRESETS, structuredMode, type PresetId } from '../../content/providers.ts';
import {
  budgetVerdict,
  failureMoment,
  planTurn,
  stepCap,
  turnEstimate,
  type ClipboardContent,
  type PlanMoment,
  type ProviderState,
  type TurnTrigger,
} from '../../core/ai/turn.ts';
import { localDay } from '../../core/clock.ts';
import type { MoodBand } from '../../core/types.ts';
import type { TaintSource } from '../../core/tools/policy.ts';
import {
  destinationOf,
  isLoopbackDestination,
  parseMainToWorker,
  type MainToWorker,
  type TurnEndCode,
  type WorkerToMain,
} from '../../shared/ai-worker.ts';
import { AI_WORKER_LIMITS } from '../../shared/limits.ts';
import {
  CHAT_END_CODES,
  LIMITS,
  type ChatChip,
  type ChatState,
  type PayloadOf,
  type ResponseOf,
} from '../../shared/ipc.ts';
import type { TokenUsage } from '../../shared/cost.ts';
import { cutText } from '../../shared/text.ts';
import type { Locale, MessageKey } from '../../i18n/translator.ts';
import { isMessageKey } from '../../i18n/translator.ts';
import { selectMemoryFacts } from '../ai-host/memory.ts';
import type { ToolCallMessage, ToolHost } from '../ai-host/tools.ts';
import type { UsageMeter } from '../ai-host/usage.ts';
import type { AiWorker } from '../ai-host/worker-lifecycle.ts';
import { assemblePrompt, type BuiltinCharacter } from '../ai/prompt.ts';
import type { Db } from '../storage/db.ts';
import type { KeyRead, SecretsStore } from '../storage/secrets.ts';
import type { Settings, SettingsStore } from '../storage/settings.ts';

/** What starts a request: typed text, or a chip (`explain-clipboard` is the only clipboard read, D-39). */
export type ChatTrigger =
  { readonly kind: 'message'; readonly text: string } | { readonly kind: 'chip'; readonly chip: ChatChip };

/** One core `turn` event (`core/types.ts`): one per phase, never per chunk. */
export type TurnBodyEvent =
  | { readonly phase: 'thinking' }
  | { readonly phase: 'talking'; readonly emotion: string | null }
  | { readonly phase: 'done'; readonly action: AiActionId | null };

export type ChatStatus = ChatState['status'];
type Stream = PayloadOf<'chat:stream'>;
type TurnAck = ResponseOf<'chat:send'>;
type ProbeAnswer = ResponseOf<'ai:test'>;
type EndCode = (typeof CHAT_END_CODES)[number];

/** The character the chat talks as: a built-in (it has a persona and lines) and its mood band now. */
export interface ChatCharacter {
  readonly id: BuiltinCharacter;
  readonly moodBand: MoodBand;
}

/**
 * The clipboard as «explain» reads it (Electron 45 `clipboard`, async); never touched for any other request. `hasData`
 * is asked only when there is no text (a copied image → `not-text`).
 */
export interface ClipboardPort {
  readText(): Promise<string>;
  hasData(): Promise<boolean>;
}

/** What «explain» found on the clipboard. */
interface ClipboardRead {
  readonly content: ClipboardContent;
  readonly text?: string;
}

export interface ChatTurnsDeps {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  /** `getKey` only here, per turn / probe; the key goes into that one port message and is dropped. */
  readonly secrets: Pick<SecretsStore, 'state' | 'hasKey' | 'getKey'>;
  readonly db: Pick<Db, 'startConversation' | 'addMessage' | 'loadMessages' | 'loadMemoryFacts'>;
  readonly tools: Pick<ToolHost, 'beginTurn' | 'endTurn' | 'stepFinished' | 'handle'>;
  readonly meter: Pick<UsageMeter, 'record' | 'chargeUnfinished' | 'dailyUsage'>;
  readonly worker: Pick<AiWorker, 'post' | 'hold' | 'recycle'>;
  readonly clipboard: ClipboardPort;
  /** The character on stage, or undefined when it has no persona (no chat). */
  readonly character: () => ChatCharacter | undefined;
  /** A core `turn` event (the stage controller dispatches it). */
  readonly body: (event: TurnBodyEvent) => void;
  /** A `chat:stream` payload for the bubble. */
  readonly push: (payload: Stream) => void;
  /** `chat:state` changed (status, disclosure, history): the controller pushes it again. */
  readonly stateChanged: () => void;
  readonly t: (key: MessageKey) => string;
  readonly locale: Locale;
  /** Wall clock (ms) and the local offset: the prompt's time, the budget day, row stamps. */
  readonly now: () => number;
  readonly tzOffsetMin: () => number;
  /** Monotonic ms (`performance.now()`): tool call durations. */
  readonly clock: () => number;
  /** A fresh unique id (`crypto.randomUUID`): every turn and probe. */
  readonly newId: () => string;
  readonly log: (line: string) => void;
}

/** Where the next turn would go, from the stored settings (no key read). */
type Target =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'ready';
      readonly preset: PresetId;
      readonly cloud: boolean;
      readonly modelId: string;
      readonly baseUrl: string | undefined;
      /** `destinationOf` the endpoint (cloud: the preset's SDK origin). */
      readonly destination: string;
    };

/** A model turn in flight. */
interface LiveTurn {
  readonly kind: 'llm';
  readonly requestId: string;
  readonly id: string;
  readonly preset: PresetId;
  readonly modelId: string;
  readonly day: number;
  readonly estimate: number;
  readonly maxSteps: number;
  readonly startTaint: readonly TaintSource[];
  readonly userText: string;
  readonly conversationId: number | null;
  readonly character: BuiltinCharacter;
  readonly deadline: ReturnType<typeof setTimeout>;
  /** The last step the turn saw start (step 0 at the `turn`, then each `tool-call{step}`). */
  lastStarted: number;
  readonly usedSteps: Set<number>;
  inputTokens: number;
  outputTokens: number;
  emotion: string | null;
  talking: boolean;
  said: number;
  buffer: string;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  traces: number;
}

/** «Explain» reading the clipboard (async) before the plan; an abort meanwhile drops it. */
interface Reading {
  readonly kind: 'reading';
  readonly requestId: string;
}

/** A request waiting for the disclosure ack (nothing was read or sent for it; the ack plans it afresh). */
interface Held {
  readonly kind: 'disclosure';
  readonly requestId: string;
  readonly trigger: ChatTrigger;
}

const CHIP_TEXT: Record<ChatChip, MessageKey> = {
  slow: 'chat.chip.slow',
  disk: 'chat.chip.disk',
  'explain-clipboard': 'chat.chip.explain',
};

const PLAN_CODE: Record<PlanMoment, EndCode> = {
  noProvider: 'no-provider',
  noSecrets: 'no-secrets',
  emptyClipboard: 'empty-clipboard',
  budget: 'budget',
};

const COALESCE_MS = Math.ceil(1000 / STREAM_COALESCE_HZ);

/** The stored settings' turn target, or none (no preset, a local / custom one without model or URL). */
function targetOf(ai: Settings['ai']): Target {
  if (ai.preset === null) return { kind: 'none' };
  const preset = PROVIDER_PRESETS[ai.preset];
  if (preset.kind === 'cloud') {
    return {
      kind: 'ready',
      preset: ai.preset,
      cloud: true,
      modelId: preset.modelId,
      baseUrl: undefined,
      destination: preset.destination,
    };
  }
  const destination = ai.baseUrl === null ? undefined : destinationOf(ai.baseUrl);
  if (ai.model === null || ai.baseUrl === null || destination === undefined) return { kind: 'none' };
  return { kind: 'ready', preset: ai.preset, cloud: false, modelId: ai.model, baseUrl: ai.baseUrl, destination };
}

const needsAck = (ai: Settings['ai'], destination: string): boolean =>
  !isLoopbackDestination(destination) && ai.disclosureAck !== destination;

export class ChatTurns {
  readonly #deps: ChatTurnsDeps;
  #current: LiveTurn | Held | Reading | undefined;
  /** The conversation the history comes from; undefined until the first model turn (and after «new chat»). */
  #conversation: { readonly id: number | null; readonly character: BuiltinCharacter } | undefined;
  readonly #probes = new Map<
    string,
    { resolve: (answer: ProbeAnswer) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(deps: ChatTurnsDeps) {
    this.#deps = deps;
  }

  /** A request is planned, held for the disclosure, or running. */
  get running(): boolean {
    return this.#current !== undefined;
  }

  /**
   * `chat:state.status`, the one «cannot chat» rule (`CHAT_DISABLED_REASONS`): no preset (or a local / custom one
   * without model or URL), a cloud preset without a key or with unreadable keys. Reads no key.
   */
  status(): ChatStatus {
    const { secrets } = this.#deps;
    const { ai } = this.#deps.settings.get();
    const target = targetOf(ai);
    if (target.kind === 'none') return { kind: 'disabled', reason: 'no-provider' };
    if (target.cloud) {
      if (secrets.state() === 'no-secrets') return { kind: 'disabled', reason: 'no-secrets' };
      if (!secrets.hasKey(target.preset)) return { kind: 'disabled', reason: 'no-key' };
    }
    return needsAck(ai, target.destination)
      ? { kind: 'enabled', disclosure: { kind: 'needed', destination: target.destination } }
      : { kind: 'enabled', disclosure: { kind: 'none' } };
  }

  /** `chat:state.history`: the current conversation as the bubble shows it (text only). */
  history(): ChatState['history'] {
    const id = this.#conversationFor(this.#deps.character()?.id);
    if (id === null) return [];
    return this.#deps.db.loadMessages(id, HISTORY_ROWS_MAX).flatMap((row): ChatState['history'] => {
      if (row.text.length === 0) return [];
      return row.role === 'user'
        ? [{ id: row.id, role: 'user', text: row.text }]
        : [{ id: row.id, role: 'assistant', text: cutText(row.text, SAY_MAX) }];
    });
  }

  /** `chat:send` / `chat:chip` (and the tray's «explain»): accepted → `start` on the stream, then the turn. */
  start(requestId: string, trigger: ChatTrigger): TurnAck {
    if (this.#current !== undefined) return { accepted: false, reason: 'turn-running' };
    const character = this.#deps.character();
    if (character === undefined || this.status().kind === 'disabled') return { accepted: false, reason: 'disabled' };
    this.#deps.push({ requestId, kind: 'start' });
    this.#begin(requestId, trigger, character);
    return { accepted: true };
  }

  /** `chat:abort` (`requestId`), or any request (close, `EndChat`, «new chat»). */
  abort(requestId?: string): void {
    const current = this.#current;
    if (current === undefined || (requestId !== undefined && current.requestId !== requestId)) return;
    if (current.kind === 'disclosure' || current.kind === 'reading') {
      this.#current = undefined;
      const character = this.#deps.character();
      this.#pushEnd(requestId ?? current.requestId, 'aborted', character?.id, null);
      return;
    }
    this.#deps.worker.post({ type: 'abort', id: current.id });
    this.#finish(current, { kind: 'stopped', code: 'aborted' });
  }

  /** `chat:new`: ends any request and starts from an empty history (its taint with it). */
  newChat(): void {
    this.abort();
    this.#conversation = undefined;
    this.#deps.stateChanged();
  }

  /**
   * `chat:privacy-ack{destination}`: stored only when it is the current destination (and not loopback), and written
   * only when it changes; a request held for it is then planned afresh (fresh clipboard read and budget verdict).
   */
  ackPrivacy(destination: string): void {
    const { settings } = this.#deps;
    const { ai } = settings.get();
    const target = targetOf(ai);
    if (target.kind === 'none' || target.destination !== destination || isLoopbackDestination(destination)) return;
    if (ai.disclosureAck !== destination) {
      try {
        settings.set({ ai: { ...ai, disclosureAck: destination } });
      } catch (error: unknown) {
        this.#deps.log(`[chat] disclosure ack not saved: ${error instanceof Error ? error.name : 'unknown'}`);
        return;
      }
    }
    this.#deps.stateChanged();
    const held = this.#current;
    const character = this.#deps.character();
    if (held?.kind !== 'disclosure') return;
    this.#current = undefined;
    if (character === undefined) {
      this.#pushEnd(held.requestId, 'no-provider', undefined, null);
      return;
    }
    this.#begin(held.requestId, held.trigger, character);
  }

  /** `ai:test` through the worker's `probeProvider`: the stored preset, its key (keyless for a custom endpoint without one). */
  probe(): Promise<ProbeAnswer> {
    const { ai } = this.#deps.settings.get();
    const target = targetOf(ai);
    if (target.kind === 'none') return Promise.resolve({ ok: false, code: 'no-provider' });
    const key = this.#readKey(target);
    if (key.kind === 'no-secrets') return Promise.resolve({ ok: false, code: 'no-secrets' });
    if (key.kind === 'none' && target.cloud) return Promise.resolve({ ok: false, code: 'no-key' });
    const id = this.#deps.newId();
    const message = parseMainToWorker({
      type: 'probe',
      id,
      preset: target.preset,
      modelId: target.modelId,
      ...(target.baseUrl === undefined ? {} : { baseUrl: target.baseUrl }),
      ...(key.kind === 'key' ? { key: key.key } : {}),
    });
    if (message === undefined) return Promise.resolve({ ok: false, code: 'provider' });
    const hold = `probe:${id}`;
    return new Promise<ProbeAnswer>((resolve) => {
      const settle = (answer: ProbeAnswer): void => {
        const entry = this.#probes.get(id);
        if (entry === undefined) return;
        clearTimeout(entry.timer);
        this.#probes.delete(id);
        this.#deps.worker.hold(hold, false);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        settle({ ok: false, code: 'timeout' });
      }, PROBE_TIMEOUT_MS + MAIN_DEADLINE_GRACE_MS);
      this.#probes.set(id, { resolve: settle, timer });
      this.#deps.worker.hold(hold, true);
      if (!this.#deps.worker.post(message)) settle({ ok: false, code: 'provider' });
    });
  }

  /** A worker message (not `ready`): the running turn's stream (stale ids dropped) or a probe's answer. */
  onWorkerMessage(message: Exclude<WorkerToMain, { type: 'ready' | 'error' | 'perf-loaded' }>): void {
    if (message.type === 'probe-result') {
      this.#probes.get(message.id)?.resolve(message.code === 'ok' ? { ok: true } : { ok: false, code: message.code });
      return;
    }
    const turn = this.#current;
    if (turn?.kind !== 'llm' || message.id !== turn.id) return;
    switch (message.type) {
      case 'emotion':
        if (turn.emotion !== message.emotion) {
          turn.emotion = message.emotion;
          this.#deps.push({ requestId: turn.requestId, kind: 'emotion', emotion: message.emotion });
        }
        return;
      case 'delta':
        this.#delta(turn, message.text);
        return;
      case 'tool-call':
        this.#toolCall(turn, message);
        return;
      case 'usage':
        this.#usage(turn, message.step, message.usage);
        return;
      case 'done':
        this.#finish(turn, { kind: 'done', reply: message.reply });
        return;
      case 'stopped':
        this.#finish(turn, { kind: 'stopped', code: message.code, retryAfterS: message.retryAfterS });
        return;
    }
  }

  /** The worker went away (crash, recycle, refused restart): the turn and every probe end as `provider`. */
  onWorkerLost(): void {
    const turn = this.#current;
    if (turn?.kind === 'llm') this.#finish(turn, { kind: 'stopped', code: 'provider' });
    for (const { resolve } of [...this.#probes.values()]) resolve({ ok: false, code: 'provider' });
  }

  /** At quit: timers cleared, nothing more is pushed. */
  dispose(): void {
    const turn = this.#current;
    if (turn?.kind === 'llm') {
      clearTimeout(turn.deadline);
      if (turn.flushTimer !== undefined) clearTimeout(turn.flushTimer);
    }
    this.#current = undefined;
    for (const { timer } of this.#probes.values()) clearTimeout(timer);
    this.#probes.clear();
  }

  // --- planning ---

  /** The target's key for one message: cloud = its slot, custom = bound to its origin, local = none (no slot). */
  #readKey(target: Extract<Target, { kind: 'ready' }>): KeyRead {
    if (PROVIDER_PRESETS[target.preset].kind === 'local') return { kind: 'none' };
    return this.#deps.secrets.getKey(target.preset, target.cloud ? undefined : target.destination);
  }

  /** The conversation id for `character` (null: none yet, the DB stored none, or another character's). */
  #conversationFor(character: BuiltinCharacter | undefined): number | null {
    const conversation = this.#conversation;
    return conversation !== undefined && conversation.character === character ? conversation.id : null;
  }

  /**
   * Plans the request; «explain» first reads the clipboard (the only read, D-39; async in Electron 45) — the request is
   * `reading` meanwhile, so an abort, a close or a second request in that gap is handled like any other.
   */
  #begin(requestId: string, trigger: ChatTrigger, character: ChatCharacter): void {
    if (trigger.kind !== 'chip' || trigger.chip !== 'explain-clipboard') {
      this.#plan(requestId, trigger, character, undefined);
      return;
    }
    const reading: Reading = { kind: 'reading', requestId };
    this.#current = reading;
    void this.#readClipboard().then((clipboard) => {
      if (this.#current !== reading) return;
      this.#current = undefined;
      this.#plan(requestId, trigger, character, clipboard);
    });
  }

  async #readClipboard(): Promise<ClipboardRead> {
    const { clipboard } = this.#deps;
    try {
      const copied = await clipboard.readText();
      if (copied.length > 0) return { content: 'text', text: copied.slice(0, CLIPBOARD_MAX * CLIPBOARD_PRECUT) };
      return { content: (await clipboard.hasData()) ? 'not-text' : 'empty' };
    } catch (error: unknown) {
      this.#deps.log(`[chat] clipboard not read: ${error instanceof Error ? error.name : 'unknown'}`);
      return { content: 'empty' };
    }
  }

  #plan(requestId: string, trigger: ChatTrigger, character: ChatCharacter, clipboard: ClipboardRead | undefined): void {
    const deps = this.#deps;
    const { ai } = deps.settings.get();
    const target = targetOf(ai);
    const now = deps.now();
    const tzOffsetMin = deps.tzOffsetMin();
    // The key is decrypted here and lives only until the `turn` message is built.
    let provider: ProviderState = 'none';
    let key: string | undefined;
    if (target.kind === 'ready') {
      const read = this.#readKey(target);
      if (read.kind === 'no-secrets') provider = 'no-secrets';
      else if (read.kind === 'key') {
        provider = 'ready';
        key = read.key;
      } else provider = target.cloud ? 'none' : 'ready';
    }
    const text = trigger.kind === 'message' ? trigger.text : deps.t(CHIP_TEXT[trigger.chip]);
    const conversationId = this.#conversationFor(character.id);
    const history = conversationId === null ? [] : deps.db.loadMessages(conversationId, HISTORY_ROWS_MAX);
    const prompt = assemblePrompt({
      characterId: character.id,
      locale: deps.locale,
      replyMode: target.kind === 'ready' ? structuredMode(target.preset, target.modelId) : 'tag',
      history,
      text,
      ...(clipboard?.text === undefined ? {} : { clipboard: clipboard.text }),
      facts: selectMemoryFacts(deps.db),
      state: { moodBand: character.moodBand, now, tzOffsetMin },
    });
    const maxSteps = stepCap('none');
    const estimate = turnEstimate({ maxSteps, ...prompt.estimate });
    const day = localDay(now, tzOffsetMin);
    const usage = deps.meter.dailyUsage(day);
    if (usage === 'unavailable' && provider === 'ready' && target.kind === 'ready' && target.cloud) {
      // Fail closed (M2-16 review): the day's spend cannot be read, so a paid call is not made.
      deps.log('[chat] usage unreadable: cloud turn blocked');
      this.#endTemplate(requestId, 'provider', 'error', character.id);
      return;
    }
    const verdict = budgetVerdict({
      usage: usage === 'unavailable' ? null : usage,
      limit: ai.dailyTokenBudget,
      estimate,
      now,
      tzOffsetMin,
    });
    if (verdict.kind === 'invalid') deps.log('[chat] budget verdict invalid');
    const plan = planTurn({
      trigger:
        clipboard === undefined
          ? { kind: 'message' }
          : ({ kind: 'explain-clipboard', clipboard: clipboard.content } satisfies TurnTrigger),
      provider,
      disclosure: target.kind === 'ready' && needsAck(ai, target.destination) ? 'needed' : 'acked',
      budget: verdict,
      historyTaint: prompt.historyTaint,
      mcp: 'none',
    });
    switch (plan.kind) {
      case 'template':
        this.#endTemplate(requestId, PLAN_CODE[plan.moment], plan.moment, character.id);
        return;
      case 'disclose':
        this.#current = { kind: 'disclosure', requestId, trigger };
        deps.stateChanged();
        return;
      case 'llm':
        break;
    }
    if (target.kind !== 'ready' || verdict.kind !== 'ok') return; // `planTurn` returns `llm` only then.
    const id = deps.newId();
    const message: MainToWorker | undefined = parseMainToWorker({
      type: 'turn',
      id,
      preset: target.preset,
      modelId: target.modelId,
      ...(target.baseUrl === undefined ? {} : { baseUrl: target.baseUrl }),
      ...(key === undefined ? {} : { key }),
      system: prompt.system,
      messages: prompt.messages,
      tools: [...plan.tools],
      taint: [...plan.taint],
      maxSteps: plan.maxSteps,
    });
    key = undefined;
    if (message === undefined) {
      deps.log('[chat] turn message outside the port contract');
      this.#endTemplate(requestId, 'provider', 'error', character.id);
      return;
    }
    if (this.#conversation === undefined || this.#conversation.character !== character.id) {
      this.#conversation = { id: deps.db.startConversation(character.id, now) ?? null, character: character.id };
    }
    const turn: LiveTurn = {
      kind: 'llm',
      requestId,
      id,
      preset: target.preset,
      modelId: target.modelId,
      day: verdict.day,
      estimate,
      maxSteps: plan.maxSteps,
      startTaint: plan.taint,
      userText: text,
      conversationId: this.#conversation.id,
      character: character.id,
      deadline: setTimeout(() => {
        this.#timedOut(id);
      }, TURN_TIMEOUT_MS + MAIN_DEADLINE_GRACE_MS),
      lastStarted: 0,
      usedSteps: new Set(),
      inputTokens: 0,
      outputTokens: 0,
      emotion: null,
      talking: false,
      said: 0,
      buffer: '',
      flushTimer: undefined,
      traces: 0,
    };
    this.#current = turn;
    deps.tools.beginTurn({
      id,
      tools: plan.tools,
      taint: plan.taint,
      maxSteps: plan.maxSteps,
      conversationId: turn.conversationId,
    });
    deps.worker.hold('turn', true);
    deps.body({ phase: 'thinking' });
    if (!deps.worker.post(message)) this.#finish(turn, { kind: 'stopped', code: 'provider' });
  }

  // --- the running turn ---

  #delta(turn: LiveTurn, text: string): void {
    const piece = cutText(text, SAY_MAX - turn.said);
    if (piece.length === 0) return;
    turn.said += piece.length;
    turn.buffer += piece;
    if (!turn.talking) {
      turn.talking = true;
      this.#deps.body({ phase: 'talking', emotion: turn.emotion });
    }
    if (turn.flushTimer === undefined) this.#flush(turn);
  }

  /** Pushes the buffered `say` now and holds the next push for `COALESCE_MS` (a throttle: leading + trailing). */
  #flush(turn: LiveTurn): void {
    if (turn.buffer.length === 0) {
      turn.flushTimer = undefined;
      return;
    }
    this.#deps.push({ requestId: turn.requestId, kind: 'delta', text: turn.buffer });
    turn.buffer = '';
    turn.flushTimer = setTimeout(() => {
      this.#flush(turn);
    }, COALESCE_MS);
  }

  #toolCall(turn: LiveTurn, call: ToolCallMessage): void {
    const deps = this.#deps;
    turn.lastStarted = Math.max(turn.lastStarted, call.step);
    const traceId = turn.traces < LIMITS.tracesMax ? turn.traces++ : undefined;
    const trace = (
      state: Extract<Stream, { kind: 'trace' }>['state'],
      ms: number | null,
      factId: number | null,
    ): void => {
      if (traceId === undefined || this.#current !== turn) return;
      deps.push({
        requestId: turn.requestId,
        kind: 'trace',
        traceId,
        tool: call.name,
        source: 'builtin',
        state,
        ms,
        factId,
      });
    };
    trace('running', null, null);
    const startedAt = deps.clock();
    void deps.tools
      .handle(call)
      .then((handled) => {
        if (handled.kind === 'ignored' || this.#current !== turn) return;
        deps.worker.post(handled.reply);
        const ms = Math.min(Math.max(0, Math.round(deps.clock() - startedAt)), AI_WORKER_LIMITS.msMax);
        trace(handled.trace.status, ms, handled.trace.factId ?? null);
      })
      .catch((error: unknown) => {
        deps.log(`[chat] tool call failed: ${error instanceof Error ? error.name : 'unknown'}`);
      });
  }

  #usage(turn: LiveTurn, step: number, usage: TokenUsage): void {
    this.#deps.tools.stepFinished(turn.id, step);
    this.#deps.meter.record({ day: turn.day, preset: turn.preset, modelId: turn.modelId, usage });
    turn.usedSteps.add(step);
    turn.inputTokens += usage.inputTokens;
    turn.outputTokens += usage.outputTokens;
  }

  #timedOut(id: string): void {
    const turn = this.#current;
    if (turn?.kind !== 'llm' || turn.id !== id) return;
    this.#deps.worker.post({ type: 'abort', id });
    this.#finish(turn, { kind: 'stopped', code: 'timeout' });
    // After the end: a worker that missed its own deadline is stuck (a runner that never settles); its loss finds no turn.
    this.#deps.worker.recycle();
  }

  #finish(
    turn: LiveTurn,
    outcome:
      | { readonly kind: 'done'; readonly reply: Extract<WorkerToMain, { type: 'done' }>['reply'] }
      | { readonly kind: 'stopped'; readonly code: TurnEndCode; readonly retryAfterS?: number | undefined },
  ): void {
    if (this.#current !== turn) return;
    const deps = this.#deps;
    this.#current = undefined;
    clearTimeout(turn.deadline);
    if (turn.flushTimer !== undefined) clearTimeout(turn.flushTimer);
    deps.worker.hold('turn', false);
    const taint = deps.tools.endTurn(turn.id) ?? [...turn.startTaint];
    if (!turn.usedSteps.has(turn.lastStarted)) {
      deps.meter.chargeUnfinished({
        day: turn.day,
        preset: turn.preset,
        modelId: turn.modelId,
        estimateTokens: Math.ceil(turn.estimate / turn.maxSteps),
      });
    }
    const createdAt = deps.now();
    this.#store(turn, {
      role: 'user',
      text: turn.userText,
      emotion: null,
      inputTokens: null,
      outputTokens: null,
      taint,
      createdAt,
    });
    if (outcome.kind === 'done') {
      const { reply } = outcome;
      const messageId = this.#store(turn, {
        role: 'assistant',
        text: reply.say,
        emotion: reply.emotion,
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        taint,
        createdAt,
      });
      deps.push({
        requestId: turn.requestId,
        kind: 'done',
        messageId,
        say: reply.say,
        emotion: reply.emotion,
        action: reply.action ?? null,
      });
      if (!turn.talking) deps.body({ phase: 'talking', emotion: reply.emotion });
      deps.body({ phase: 'done', action: reply.action ?? null });
      return;
    }
    const retryAfterS = outcome.code === 'busy' ? (outcome.retryAfterS ?? null) : null;
    this.#pushEnd(turn.requestId, outcome.code, turn.character, retryAfterS);
    deps.body({ phase: 'done', action: null });
  }

  /** Stores one row of the turn's conversation; its id, or null when nothing was stored. */
  #store(turn: LiveTurn, row: Omit<Parameters<ChatTurnsDeps['db']['addMessage']>[0], 'conversationId'>): number | null {
    if (turn.conversationId === null) return null;
    try {
      const result = this.#deps.db.addMessage({ ...row, conversationId: turn.conversationId });
      return result.ok ? result.id : null;
    } catch (error: unknown) {
      this.#deps.log(`[chat] message not stored: ${error instanceof Error ? error.name : 'unknown'}`);
      return null;
    }
  }

  // --- ends without a reply ---

  /** A template answer (no model call): the error end with the character's line; the body says it. */
  #endTemplate(requestId: string, code: EndCode, moment: AiLineMoment, character: BuiltinCharacter): void {
    this.#deps.push({ requestId, kind: 'error', code, say: this.#line(character, moment), retryAfterS: null });
    this.#deps.body({ phase: 'talking', emotion: null });
    this.#deps.body({ phase: 'done', action: null });
  }

  #pushEnd(
    requestId: string,
    code: TurnEndCode | EndCode,
    character: BuiltinCharacter | undefined,
    retryAfterS: number | null,
  ): void {
    const moment = failureMomentOf(code);
    this.#deps.push({
      requestId,
      kind: 'error',
      code,
      say: character === undefined ? null : this.#line(character, moment),
      retryAfterS,
    });
  }

  #line(character: BuiltinCharacter, moment: AiLineMoment): string | null {
    const key = aiLineKey(lineCharacterOf(character), moment);
    if (!isMessageKey(key)) return null;
    const text = this.#deps.t(key);
    return text.length > 0 ? cutText(text, SAY_MAX) : null;
  }
}

/** How much of the clipboard is read into a prompt input at most: `dataBlock` cuts the rest and marks it truncated. */
const CLIPBOARD_PRECUT = 2;

const END_MOMENT: Partial<Record<EndCode, AiLineMoment>> = {
  'no-provider': 'noProvider',
  'no-secrets': 'noSecrets',
  'empty-clipboard': 'emptyClipboard',
  budget: 'budget',
};

const isTurnFailure = (code: string): code is TurnFailure => (TURN_FAILURES as readonly string[]).includes(code);

/** The line moment of an end code: a template moment, else the failure's (`failureMoment`); `aborted` → `abort`. */
function failureMomentOf(code: EndCode): AiLineMoment {
  if (code === 'aborted') return 'abort';
  return END_MOMENT[code] ?? (isTurnFailure(code) ? failureMoment(code) : 'error');
}
