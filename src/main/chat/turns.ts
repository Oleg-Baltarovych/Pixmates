// The chat's turns in main (plan M2-18; ADR 017 §2; D-43): one request at a time, from a typed message or a chip to the
// worker and back to the bubble. Electron-free: the controller (`controller.ts`) and `index.ts` hand in the stores,
// the worker, the clipboard and the sinks.
// - The disclosure gate comes first (security m1): a request to a destination whose ack is missing (`===` of the
//   stored ack and the turn's destination; loopback needs none) is held before anything is read — no clipboard, no
//   key. The ack plans it afresh; a settings change that moves the target ends it (`settingsChanged`).
// - Planning (`core/ai/turn.ts` `planTurn`), fresh for every request: the provider state from the settings and the
//   secrets' state (no key read); the clipboard is read ONLY for the «explain» chip (D-39); the prompt
//   (`main/ai/prompt.ts` `assemblePrompt`) with the reply mode of the preset + model and the history of the current
//   conversation, whose kept rows' taints are the `historyTaint`; the budget verdict over the meter's day counter,
//   the day captured once for the whole turn (`unavailable` → blocked for every non-loopback destination, the
//   `budget` line). The key is decrypted only once the plan is a model call, into that one `turn` message. A throw
//   anywhere in planning ends the request with the `error` line (it never wedges the bubble).
// - A model turn: a fresh UUID; the tool host (`ai-host/tools.ts`) gets the same tools / taint / step cap; worker
//   stream messages of any other id are stale; `delta`s are capped at `SAY_MAX` per turn and coalesced to
//   `STREAM_COALESCE_HZ`; each `usage{step}` is metered under the turn's day and tells the tool host the step is over;
//   main's own deadline (`TURN_TIMEOUT_MS` + `MAIN_DEADLINE_GRACE_MS`) aborts and recycles a worker that stopped
//   answering; after a user abort a worker that does not confirm it within `MAIN_DEADLINE_GRACE_MS` is recycled too
//   (an abort is posted only to a running worker: it never forks one). At the end the user row (only the typed / chip
//   text) and the reply are stored with the FINAL taint (`toolHost.endTurn`), and every step that started
//   (`step-start{step}` / `tool-call{step}`) without its `usage` is charged its estimated input (`chargeUnfinished`,
//   core `turnEstimate().stepInput`); nothing started, nothing charged.
// - «Чому червоний?» (`explain-ci`, M4-15): the CI watcher's held failure is read (async, `reading` like the clipboard)
//   and attached as one `ci-log` block; without a failure, a provider, or budget, `planTurn` answers a `ci-template`
//   rendered here with plain UI text (`chat.ci.*`: workflow / job / step, then the reason's character line) — no model
//   call. This works while the chat is otherwise disabled (no provider): the template needs none.
// - Dev tools (M4-15): the turn offers them per `dev.offer()` (`planTurn` `dev`); their calls run in the tool host.
// - Body: one core `turn` event per phase (thinking → talking with the emotion → done with the action).
// - `ai:test` probes go through the same worker (`probe` / `probe-result`), each with its own deadline.
import { ciFactsText } from '../../i18n/ci-facts.ts';
import {
  CLIPBOARD_MAX,
  CLIPBOARD_PRECUT,
  CLIPBOARD_SCAN,
  HISTORY_ROWS_MAX,
  MAIN_DEADLINE_GRACE_MS,
  PROBE_TIMEOUT_MS,
  SAY_MAX,
  STREAM_COALESCE_HZ,
  TURN_FAILURES,
  TURN_TIMEOUT_MS,
  type TurnFailure,
} from '../../content/ai.ts';
import { NEUTRAL, type AiActionId } from '../../content/ai-actions.ts';
import {
  lineCharacterOf,
  aiLineKey,
  noticeLineKey,
  type AiLineMoment,
  type NoticeLineMoment,
} from '../../content/lines.ts';
import { PROVIDER_PRESETS, structuredMode, type PresetId } from '../../content/providers.ts';
import {
  budgetVerdict,
  type BudgetVerdict,
  failureMoment,
  planTurn,
  stepCap,
  turnEstimate,
  type CiTemplate,
  type CiTemplateReason,
  type ClipboardContent,
  type DevOffer,
  type PlanMoment,
  type ProviderState,
  type TurnEstimate,
  type TurnPlan,
  type TurnTrigger,
} from '../../core/ai/turn.ts';
import { localDay } from '../../core/clock.ts';
import type { MoodBand } from '../../core/types.ts';
import type { TaintSource } from '../../core/tools/policy.ts';
import {
  destinationOf,
  disclosureCovers,
  disclosureSetOf,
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
  type BubbleChip,
  type ChatChip,
  type ChatState,
  type PayloadOf,
  type ResponseOf,
} from '../../shared/ipc.ts';
import type { TokenUsage } from '../../shared/cost.ts';
import { maskTokens } from '../../shared/dev-config.ts';
import { escapeMarkdown } from '../../shared/markdown.ts';
import { cutText } from '../../shared/text.ts';
import type { Locale, MessageKey, MessageValues } from '../../i18n/translator.ts';
import { isMessageKey } from '../../i18n/translator.ts';
import { selectMemoryFacts } from '../ai-host/memory.ts';
import type { ToolCallMessage, ToolHost } from '../ai-host/tools.ts';
import type { UsageMeter } from '../ai-host/usage.ts';
import type { AiWorker, WorkerHold } from '../ai-host/worker-lifecycle.ts';
import type { CiFailureText } from '../ai/ci-log.ts';
import { assemblePrompt, type BuiltinCharacter } from '../ai/prompt.ts';
import { normalizeUntrusted } from '../ai/untrusted.ts';
import type { Db } from '../storage/db.ts';
import type { KeyRead, SecretsStore } from '../storage/secrets.ts';
import type { Settings, SettingsStore } from '../storage/settings.ts';

/**
 * What starts a request: typed text, a chip (`explain-clipboard` is the only clipboard read, D-39), or the CI notice's
 * «Чому червоний?» chip (`explain-ci`, M4-15; `chat:chip` carries it from M4-16).
 */
export type ChatTrigger =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'chip'; readonly chip: BubbleChip }
  | { readonly kind: 'explain-ci' };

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

/** What a request attaches, read before the plan: the clipboard («explain»), or the CI failure (`explain-ci`). */
type Attachment =
  | { readonly kind: 'clipboard'; readonly read: ClipboardRead }
  | { readonly kind: 'ci'; readonly failure: CiFailureText | null };

/** The dev companion as the chat sees it (M4-15; `index.ts` wires the settings, the CI watcher and the drafts). */
export interface ChatDevPort {
  /** Which dev tools a turn may offer now (`planTurn` `dev`): read per plan. */
  offer(): DevOffer;
  /** The CI watcher's held failure once read, or null (`explain-ci`). */
  ciFailure(): Promise<CiFailureText | null>;
  /** «New chat»: the conversation's handoff drafts are cancelled (`companion/handoffs.ts`). */
  conversationEnded(conversationId: number | null): void;
}

export interface ChatTurnsDeps {
  readonly settings: Pick<SettingsStore, 'get' | 'set'>;
  /** `getKey` only here, per turn / probe; the key goes into that one port message and is dropped. */
  readonly secrets: Pick<SecretsStore, 'state' | 'hasKey' | 'getKey'>;
  readonly db: Pick<Db, 'startConversation' | 'addMessage' | 'loadMessages' | 'loadMemoryFacts'>;
  readonly tools: Pick<ToolHost, 'beginTurn' | 'endTurn' | 'stepFinished' | 'handle'>;
  readonly meter: Pick<UsageMeter, 'record' | 'chargeUnfinished' | 'dailyUsage'>;
  readonly worker: Pick<AiWorker, 'running' | 'post' | 'hold' | 'recycle'>;
  readonly clipboard: ClipboardPort;
  /** The character on stage, or undefined when it has no persona (no chat). */
  readonly character: () => ChatCharacter | undefined;
  /** A core `turn` event (the stage controller dispatches it). */
  readonly body: (event: TurnBodyEvent) => void;
  /** A `chat:stream` payload for the bubble. */
  readonly push: (payload: Stream) => void;
  /** `chat:state` changed (status, disclosure, history): the controller pushes it again. */
  readonly stateChanged: () => void;
  readonly t: (key: MessageKey, values?: MessageValues) => string;
  /** The dev companion; absent = every dev feature off (no dev tool, `explain-ci` answers `ciNone`). */
  readonly dev?: ChatDevPort;
  /**
   * The dev tokens to mask in a clipboard read (M4-18): the listener's live token and the stored one, read per
   * «explain»; absent = none. Masked before the pre-cut, so a token cut at the edge never leaves its head behind.
   */
  readonly devTokens?: () => readonly string[];
  /** The app's current locale: the prompt's language (read per turn). */
  readonly locale: () => Locale;
  /** Wall clock (ms) and the local offset: the prompt's time, the budget day, row stamps. */
  readonly now: () => number;
  readonly tzOffsetMin: () => number;
  /** Monotonic ms (`performance.now()`): tool call durations. */
  readonly clock: () => number;
  /** A fresh unique id (`crypto.randomUUID`): every turn and probe. */
  readonly newId: () => string;
  readonly log: (line: string) => void;
  /**
   * Eval only (`pnpm eval --structured`, M2-25 review): the Ollama native allow-list the prompt's reply format follows,
   * the same override the harness hands `buildModel`. Production never passes it (content's `nativeModels`).
   */
  readonly nativeModels?: readonly string[];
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
type ReadyTarget = Extract<Target, { kind: 'ready' }>;
type LlmPlan = Extract<TurnPlan, { kind: 'llm' }>;

/** A planned model turn, waiting for its key (`#send`) and then posted (`#post`). */
interface SendRequest {
  readonly requestId: string;
  readonly character: BuiltinCharacter;
  readonly target: ReadyTarget;
  readonly plan: LlmPlan;
  readonly prompt: Prompt;
  readonly text: string;
  readonly day: number;
  readonly now: number;
  readonly estimate: TurnEstimate;
  /** The `explain-ci` failure attached to this turn (null otherwise): a key read failure still names its job / step. */
  readonly ciFailure: CiFailureText | null;
}

/** Without a dev port: every dev feature off. */
const DEV_OFF: DevOffer = { ciFailure: false, handoff: false, status: false };

type Prompt = ReturnType<typeof assemblePrompt>;

/** A model turn in flight. */
interface LiveTurn {
  readonly kind: 'llm';
  readonly requestId: string;
  readonly id: string;
  readonly preset: PresetId;
  readonly modelId: string;
  readonly day: number;
  /** What a started step without `usage` is charged (core `turnEstimate`). */
  readonly stepInput: TurnEstimate['stepInput'];
  readonly startTaint: readonly TaintSource[];
  readonly userText: string;
  readonly conversationId: number | null;
  readonly character: BuiltinCharacter;
  readonly deadline: ReturnType<typeof setTimeout>;
  /** Steps the worker said started (`step-start{step}`, or a `tool-call{step}`); bounded by the port's step cap. */
  readonly startedSteps: Set<number>;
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

/** An async read before the plan (the clipboard, the CI failure) or before the post (the key); an abort drops it. */
interface Reading {
  readonly kind: 'reading';
  readonly requestId: string;
}

/** A request waiting for the ack of `destination` (nothing was read or sent for it; the ack plans it afresh). */
interface Held {
  readonly kind: 'disclosure';
  readonly requestId: string;
  readonly trigger: ChatTrigger;
  readonly destination: string;
}

/** The user text a chip sends (also the eval's, `tools/lib/eval-run.ts`). */
/** The user text of the `explain-ci` chip (stored as the turn's user row, like a chip's). */
export const EXPLAIN_CI_TEXT: MessageKey = 'chat.chip.explainCi';

export const CHIP_TEXT: Record<ChatChip, MessageKey> = {
  slow: 'chat.chip.slow',
  disk: 'chat.chip.disk',
  'explain-clipboard': 'chat.chip.explain',
  'explain-ci': EXPLAIN_CI_TEXT,
};

/**
 * The CI facts of a `ciRed` template (ADR 019 §4: plain UI text naming the job and step; the names are the watcher's
 * cleaned, capped text, and i18next inserts them as values, never as keys; the bubble renders the say as Markdown, so
 * each name is `escapeMarkdown`-ed: literal and still readable, M4-15 ai review): `chat.ci.red` without a job,
 * `chat.ci.redNamed` with one, `chat.ci.redNamedStep` with a job and a step; an unread workflow name is left out
 * (`chat.ci.redAnon*`, M4-24, `ciFactsText`).
 */
export function ciRedFacts(
  t: (key: MessageKey, values?: MessageValues) => string,
  failure: Pick<CiFailureText, 'workflow' | 'job' | 'step'>,
): string {
  const escaped = (name: string | null): string | null => (name === null ? null : escapeMarkdown(name));
  return ciFactsText(t, {
    workflow: escaped(failure.workflow),
    job: escaped(failure.job),
    step: escaped(failure.step),
  });
}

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

/** Any dev feature that can put dev data into a turn is on: the disclosure names the dev data too (`v2-dev`). */
const devDataOn = ({ dev }: Settings): boolean => dev.hooks || dev.mcp || dev.ci;

/**
 * The disclosure is needed: a non-loopback destination whose ack is missing, for another destination (`===`), or for
 * a text that did not name the data that may go now (`disclosureCovers`, M4-15 ai review).
 */
const needsAck = (settings: Settings, destination: string): boolean =>
  !isLoopbackDestination(destination) &&
  (settings.ai.disclosureAck !== destination ||
    !disclosureCovers(settings.ai.disclosureSet, disclosureSetOf(devDataOn(settings))));

export class ChatTurns {
  readonly #deps: ChatTurnsDeps;
  #current: LiveTurn | Held | Reading | undefined;
  /** The conversation the history comes from; undefined until the first model turn (and after «new chat»). */
  #conversation: { readonly id: number | null; readonly character: BuiltinCharacter } | undefined;
  /** An aborted turn whose `stopped` / `done` has not come back yet: no answer in time → the worker is recycled. */
  #drain: { readonly id: string; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  readonly #probes = new Map<
    string,
    { resolve: (answer: ProbeAnswer) => void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(deps: ChatTurnsDeps) {
    this.#deps = deps;
  }

  /**
   * `chat:state.status`, the one «cannot chat» rule (`CHAT_DISABLED_REASONS`): no preset (or a local / custom one
   * without model or URL), a cloud preset without a key or with unreadable keys. Reads no key.
   */
  status(): ChatStatus {
    const { secrets } = this.#deps;
    const settings = this.#deps.settings.get();
    const target = targetOf(settings.ai);
    if (target.kind === 'none') return { kind: 'disabled', reason: 'no-provider' };
    if (target.cloud) {
      if (secrets.state() === 'no-secrets') return { kind: 'disabled', reason: 'no-secrets' };
      if (!secrets.hasKey(target.preset)) return { kind: 'disabled', reason: 'no-key' };
    }
    return needsAck(settings, target.destination)
      ? {
          kind: 'enabled',
          disclosure: { kind: 'needed', destination: target.destination, dev: devDataOn(settings) },
        }
      : { kind: 'enabled', disclosure: { kind: 'none' } };
  }

  /**
   * `chat:copy`: the full stored text of an assistant row of the current conversation (not the bubble's `SAY_MAX` cut),
   * or undefined. Code blocks are numbered over the cut view (`codeBlocks` bounds itself to `MD_INPUT_MAX` = `SAY_MAX`,
   * the same `cutText` prefix `history()` sends), so the page's copy buttons and main agree.
   */
  replyText(messageId: number): string | undefined {
    const id = this.#conversationFor(this.#deps.character()?.id);
    if (id === null) return undefined;
    const row = this.#deps.db.loadMessages(id, HISTORY_ROWS_MAX).find((r) => r.id === messageId);
    return row?.role === 'assistant' ? row.text : undefined;
  }

  /**
   * The current conversation of the character on stage (its drafts are the bubble's cards): its id, null when the chat
   * stored none, undefined when there is none (no turn yet, «new chat», another character).
   */
  currentConversation(): number | null | undefined {
    const conversation = this.#conversation;
    const character = this.#deps.character()?.id;
    return conversation !== undefined && conversation.character === character ? conversation.id : undefined;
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
    // `explain-ci` answers its template without a provider, so it is not refused for a disabled chat.
    if (character === undefined || (trigger.kind !== 'explain-ci' && this.status().kind === 'disabled')) {
      return { accepted: false, reason: 'disabled' };
    }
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
    this.#postAbort(current.id, true);
    this.#finish(current, { kind: 'stopped', code: 'aborted' });
  }

  /**
   * The AI settings changed (`ai:set`): a request held for the disclosure of a destination that is no longer the
   * target ends (the abort line; `no-provider` when nothing is configured) instead of waiting for an ack that cannot
   * come; then `chat:state` is pushed again.
   */
  settingsChanged(): void {
    const held = this.#current;
    if (held?.kind === 'disclosure') {
      const target = targetOf(this.#deps.settings.get().ai);
      if (target.kind === 'none' || target.destination !== held.destination) {
        this.#current = undefined;
        const code = target.kind === 'none' ? 'no-provider' : 'aborted';
        this.#pushEnd(held.requestId, code, this.#deps.character()?.id, null);
      }
    }
    this.#deps.stateChanged();
  }

  /** `chat:new`: ends any request and starts from an empty history (its taint with it). */
  newChat(): void {
    this.abort();
    this.#endConversation();
    this.#conversation = undefined;
    this.#deps.stateChanged();
  }

  /**
   * `chat:privacy-ack{destination, dev}`: stored only when it is the current destination (and not loopback), with the
   * data set of the text the user was shown (`dev` = the dev line was on it), and written only when it changes; a
   * request held for it is then planned afresh (fresh clipboard read and budget verdict). An ack of the plain text while
   * a dev feature is now on still leaves the disclosure needed: the held request is held again and the dev line shown.
   * The page's `dev` flag is not trusted on its own (M4-15/16 security review): it counts only while a dev feature is on
   * (main showed the dev line only then), so `dev: true` with every dev feature off stores `v2`, never `v2-dev`.
   */
  ackPrivacy(destination: string, dev: boolean): void {
    const { settings } = this.#deps;
    const { ai } = settings.get();
    const target = targetOf(ai);
    if (target.kind === 'none' || target.destination !== destination || isLoopbackDestination(destination)) return;
    const disclosureSet = disclosureSetOf(dev && devDataOn(settings.get()));
    if (ai.disclosureAck !== destination || !disclosureCovers(ai.disclosureSet, disclosureSet)) {
      try {
        settings.set({ ai: { ...ai, disclosureAck: destination, disclosureSet } });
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
  async probe(): Promise<ProbeAnswer> {
    const { ai } = this.#deps.settings.get();
    const target = targetOf(ai);
    if (target.kind === 'none') return { ok: false, code: 'no-provider' };
    const key = await this.#readKey(target);
    if (key.kind === 'no-secrets') return { ok: false, code: 'no-secrets' };
    if (key.kind === 'none' && target.cloud) return { ok: false, code: 'no-key' };
    const id = this.#deps.newId();
    const message = parseMainToWorker({
      type: 'probe',
      id,
      preset: target.preset,
      modelId: target.modelId,
      ...(target.baseUrl === undefined ? {} : { baseUrl: target.baseUrl }),
      ...(key.kind === 'key' ? { key: key.key } : {}),
    });
    if (message === undefined) return { ok: false, code: 'provider' };
    const hold: WorkerHold = `probe:${id}`;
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
    if ((message.type === 'stopped' || message.type === 'done') && this.#drain?.id === message.id) this.#endDrain();
    const turn = this.#current;
    if (turn?.kind !== 'llm' || message.id !== turn.id) return;
    switch (message.type) {
      case 'step-start':
        turn.startedSteps.add(message.step);
        return;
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
    this.#endDrain();
    const turn = this.#current;
    if (turn?.kind === 'llm') this.#finish(turn, { kind: 'stopped', code: 'provider' });
    for (const { resolve } of [...this.#probes.values()]) resolve({ ok: false, code: 'provider' });
  }

  /** At quit: timers cleared, a pending probe answers `provider`, nothing more is pushed. */
  dispose(): void {
    const turn = this.#current;
    if (turn?.kind === 'llm') {
      clearTimeout(turn.deadline);
      if (turn.flushTimer !== undefined) clearTimeout(turn.flushTimer);
    }
    this.#current = undefined;
    this.#endDrain();
    for (const { resolve } of [...this.#probes.values()]) resolve({ ok: false, code: 'provider' });
  }

  // --- planning ---

  /** The target's key for one message: cloud = its slot, custom = bound to its origin, local = none (no slot). */
  #readKey(target: ReadyTarget): Promise<KeyRead> {
    if (PROVIDER_PRESETS[target.preset].kind === 'local') return Promise.resolve({ kind: 'none' });
    // A rejected read (none expected: the store catches its own errors) counts as unreadable keys, never a wedge.
    return this.#deps.secrets
      .getKey(target.preset, target.cloud ? undefined : target.destination)
      .catch((): KeyRead => ({ kind: 'no-secrets' }));
  }

  /**
   * The current conversation is over («new chat», or a turn as another character replaces it): the dev port drops its
   * handoff drafts (`conversationEnded`; a conversation the DB stored none for is `null`). A throw is logged by name.
   */
  #endConversation(): void {
    const ended = this.#conversation;
    if (ended === undefined) return;
    try {
      this.#deps.dev?.conversationEnded(ended.id);
    } catch (error: unknown) {
      this.#deps.log(`[chat] drafts not dropped: ${error instanceof Error ? error.name : 'unknown'}`);
    }
  }

  /** The conversation id for `character` (null: none yet, the DB stored none, or another character's). */
  #conversationFor(character: BuiltinCharacter | undefined): number | null {
    const conversation = this.#conversation;
    return conversation !== undefined && conversation.character === character ? conversation.id : null;
  }

  /**
   * The disclosure gate, then the plan; «explain» first reads the clipboard (the only read, D-39; async in Electron 45)
   * — the request is `reading` meanwhile, so an abort, a close or a second request in that gap is handled like any
   * other. Planning runs guarded on both paths.
   */
  #begin(requestId: string, trigger: ChatTrigger, character: ChatCharacter): void {
    if (trigger.kind === 'explain-ci') {
      this.#beginCi(requestId, trigger, character);
      return;
    }
    const settings = this.#deps.settings.get();
    const target = targetOf(settings.ai);
    if (target.kind === 'ready' && needsAck(settings, target.destination)) {
      this.#current = { kind: 'disclosure', requestId, trigger, destination: target.destination };
      this.#deps.stateChanged();
      return;
    }
    if (trigger.kind !== 'chip' || trigger.chip !== 'explain-clipboard') {
      this.#guarded(requestId, trigger, character, undefined);
      return;
    }
    const reading: Reading = { kind: 'reading', requestId };
    this.#current = reading;
    void this.#readClipboard().then((clipboard) => {
      if (this.#current !== reading) return;
      this.#current = undefined;
      this.#guarded(requestId, trigger, character, { kind: 'clipboard', read: clipboard });
    });
  }

  /**
   * `explain-ci`: the watcher's failure is read first (`reading`, async), then planned like any request: the
   * disclosure is asked only when `planTurn` says so (`disclose`), i.e. after the failure, the provider and the budget
   * verdict allow a model call; a template answer needs no ack (M4-15 ai review). The ack plans it afresh, with a
   * fresh read.
   */
  #beginCi(requestId: string, trigger: ChatTrigger, character: ChatCharacter): void {
    const reading: Reading = { kind: 'reading', requestId };
    this.#current = reading;
    void this.#readCiFailure().then((failure) => {
      if (this.#current !== reading) return;
      this.#current = undefined;
      this.#guarded(requestId, trigger, character, { kind: 'ci', failure });
    });
  }

  async #readCiFailure(): Promise<CiFailureText | null> {
    const dev = this.#deps.dev;
    if (dev === undefined) return null;
    try {
      return await dev.ciFailure();
    } catch (error: unknown) {
      this.#deps.log(`[chat] CI failure not read: ${error instanceof Error ? error.name : 'unknown'}`);
      return null;
    }
  }

  /** `dev.offer()` (all off without a port or when it throws); `explain-ci` uses its own read for `ciFailure`. */
  #devOffer(attachment: Attachment | undefined): DevOffer {
    let offer = DEV_OFF;
    try {
      offer = this.#deps.dev?.offer() ?? DEV_OFF;
    } catch (error: unknown) {
      this.#deps.log(`[chat] dev offer not read: ${error instanceof Error ? error.name : 'unknown'}`);
    }
    return attachment?.kind === 'ci' ? { ...offer, ciFailure: attachment.failure !== null } : offer;
  }

  /** `#plan`, with any throw ending the request as `provider` (the `error` line): a bug never wedges the bubble. */
  #guarded(
    requestId: string,
    trigger: ChatTrigger,
    character: ChatCharacter,
    attachment: Attachment | undefined,
  ): void {
    try {
      this.#plan(requestId, trigger, character, attachment);
    } catch (error: unknown) {
      this.#deps.log(`[chat] turn not planned: ${error instanceof Error ? error.name : 'unknown'}`);
      this.#endFailed(requestId, character.id);
    }
  }

  /** A throw while planning or posting `requestId`: it ends as `provider` (the `error` line), never wedged. */
  #endFailed(requestId: string, character: BuiltinCharacter): void {
    try {
      const current = this.#current;
      if (current?.kind === 'llm' && current.requestId === requestId) {
        this.#finish(current, { kind: 'stopped', code: 'provider' });
        return;
      }
      if (current?.requestId === requestId) this.#current = undefined;
      this.#endTemplate(requestId, 'provider', 'error', character);
    } catch (again: unknown) {
      this.#deps.log(`[chat] failed turn not ended: ${again instanceof Error ? again.name : 'unknown'}`);
    }
  }

  async #readClipboard(): Promise<ClipboardRead> {
    const { clipboard } = this.#deps;
    try {
      const copied = await clipboard.readText();
      if (copied.length > 0) {
        // Raw pre-cut → normalize → mask → cut (M4-24): the raw cut bounds the work on main's thread and keeps a
        // token that starts inside it whole; the mask sees what the data block will show (normalization would
        // rebuild a split or fullwidth token after a raw mask); a token the final cut would split is already masked.
        const tokens = this.#deps.devTokens?.() ?? [];
        const longest = tokens.reduce((max, token) => Math.max(max, token.length), 0);
        const raw = copied.slice(0, CLIPBOARD_MAX * CLIPBOARD_SCAN + 2 * longest);
        const masked = maskTokens(normalizeUntrusted(raw), tokens);
        return { content: 'text', text: masked.slice(0, CLIPBOARD_MAX * CLIPBOARD_PRECUT) };
      }
      return { content: (await clipboard.hasData()) ? 'not-text' : 'empty' };
    } catch (error: unknown) {
      this.#deps.log(`[chat] clipboard not read: ${error instanceof Error ? error.name : 'unknown'}`);
      return { content: 'empty' };
    }
  }

  /** Whether the target can be called, from the settings and the secrets' state (nothing is decrypted here). */
  #providerState(target: ReadyTarget): ProviderState {
    const { secrets } = this.#deps;
    if (!target.cloud) return 'ready';
    if (secrets.state() === 'no-secrets') return 'no-secrets';
    return secrets.hasKey(target.preset) ? 'ready' : 'none';
  }

  #prompt(
    target: ReadyTarget,
    character: ChatCharacter,
    text: string,
    attachment: Attachment | undefined,
    at: { readonly now: number; readonly tzOffsetMin: number },
  ): Prompt {
    const clipboard = attachment?.kind === 'clipboard' ? attachment.read.text : undefined;
    const ciFailure = attachment?.kind === 'ci' ? attachment.failure : null;
    const deps = this.#deps;
    const conversationId = this.#conversationFor(character.id);
    return assemblePrompt({
      characterId: character.id,
      locale: deps.locale(),
      replyMode: structuredMode(target.preset, target.modelId, deps.nativeModels),
      history: conversationId === null ? [] : deps.db.loadMessages(conversationId, HISTORY_ROWS_MAX),
      text,
      ...(clipboard === undefined ? {} : { clipboard }),
      ...(ciFailure === null ? {} : { ciFailure }),
      facts: selectMemoryFacts(deps.db),
      state: { moodBand: character.moodBand, now: at.now, tzOffsetMin: at.tzOffsetMin },
    });
  }

  #plan(requestId: string, trigger: ChatTrigger, character: ChatCharacter, attachment: Attachment | undefined): void {
    const deps = this.#deps;
    const settings = deps.settings.get();
    const { ai } = settings;
    const target = targetOf(ai);
    if (target.kind === 'none') {
      if (attachment?.kind === 'ci') {
        // No provider: core answers `explain-ci` with its template (nothing else in the input matters for it).
        const plan = planTurn({
          trigger: { kind: 'explain-ci' },
          provider: 'none',
          disclosure: 'acked',
          budget: { kind: 'invalid' },
          historyTaint: [],
          mcp: 'none',
          dev: this.#devOffer(attachment),
        });
        if (plan.kind !== 'ci-template') throw new Error('explain-ci without a provider planned a model call');
        this.#endCiTemplate(requestId, plan, attachment.failure, character.id);
        return;
      }
      this.#endTemplate(requestId, 'no-provider', 'noProvider', character.id);
      return;
    }
    const now = deps.now();
    const tzOffsetMin = deps.tzOffsetMin();
    // The day is captured once for the whole turn: the budget, the meter and the charge all count under it.
    const day = localDay(now, tzOffsetMin);
    const text =
      trigger.kind === 'message'
        ? trigger.text
        : deps.t(trigger.kind === 'chip' ? CHIP_TEXT[trigger.chip] : EXPLAIN_CI_TEXT);
    const prompt = this.#prompt(target, character, text, attachment, { now, tzOffsetMin });
    const estimate = turnEstimate({ maxSteps: stepCap('none'), ...prompt.estimate });
    const usage = deps.meter.dailyUsage(day);
    const blocked = usage === 'unavailable' && !isLoopbackDestination(target.destination);
    if (blocked && attachment?.kind !== 'ci') {
      // Fail closed (M2-16 review): the day's spend cannot be read, so no call that may cost is made (a custom
      // endpoint may be paid too); only a loopback model runs.
      deps.log('[chat] usage unreadable: non-loopback turn blocked');
      this.#endTemplate(requestId, 'budget', 'budget', character.id);
      return;
    }
    // `explain-ci` blocked the same way still answers its CI template (the `invalid` verdict is the budget reason).
    const verdict: BudgetVerdict = blocked
      ? { kind: 'invalid' }
      : budgetVerdict({
          usage: usage === 'unavailable' ? null : usage,
          limit: ai.dailyTokenBudget,
          estimate: estimate.total,
          now,
          tzOffsetMin,
        });
    if (blocked) deps.log('[chat] usage unreadable: CI template only');
    else if (verdict.kind === 'invalid') deps.log('[chat] budget verdict invalid');
    const plan = planTurn({
      trigger: triggerOf(attachment),
      provider: this.#providerState(target),
      disclosure: needsAck(settings, target.destination) ? 'needed' : 'acked',
      budget: verdict,
      historyTaint: prompt.historyTaint,
      mcp: 'none',
      dev: this.#devOffer(attachment),
    });
    switch (plan.kind) {
      case 'template':
        this.#endTemplate(requestId, PLAN_CODE[plan.moment], plan.moment, character.id);
        return;
      case 'ci-template':
        this.#endCiTemplate(requestId, plan, attachment?.kind === 'ci' ? attachment.failure : null, character.id);
        return;
      case 'disclose':
        // `explain-ci` is held here (after its template checks); `#begin` holds any other unacked request before
        // planning, so for those this is a backstop.
        this.#current = { kind: 'disclosure', requestId, trigger, destination: target.destination };
        deps.stateChanged();
        return;
      case 'llm':
        this.#send({
          requestId,
          character: character.id,
          target,
          plan,
          prompt,
          text,
          day,
          now,
          estimate,
          ciFailure: attachment?.kind === 'ci' ? attachment.failure : null,
        });
        return;
    }
  }

  /**
   * A planned model turn: the secret is decrypted (async `safeStorage`) while the request is `reading`, so an abort,
   * a close or a second request in that gap is handled like any other; then it is posted.
   */
  #send(request: SendRequest): void {
    const reading: Reading = { kind: 'reading', requestId: request.requestId };
    this.#current = reading;
    void this.#readKey(request.target).then((secret) => {
      if (this.#current !== reading) return;
      this.#current = undefined;
      try {
        this.#post(request, secret);
      } catch (error: unknown) {
        this.#deps.log(`[chat] turn not posted: ${error instanceof Error ? error.name : 'unknown'}`);
        this.#endFailed(request.requestId, request.character);
      }
    });
  }

  /** Posts a planned model turn: the secret goes into the `turn` message only. */
  #post(request: SendRequest, secret: KeyRead): void {
    const deps = this.#deps;
    const { requestId, character, target, plan, prompt, ciFailure } = request;
    const unreadable: CiTemplateReason | null =
      secret.kind === 'no-secrets' ? 'noSecrets' : secret.kind === 'none' && target.cloud ? 'noProvider' : null;
    if (unreadable !== null) {
      if (ciFailure !== null)
        this.#endCiTemplate(requestId, { moment: 'ciRed', reason: unreadable }, ciFailure, character);
      else this.#endTemplate(requestId, PLAN_CODE[unreadable], unreadable, character);
      return;
    }
    const id = deps.newId();
    const message: MainToWorker | undefined = parseMainToWorker({
      type: 'turn',
      id,
      preset: target.preset,
      modelId: target.modelId,
      ...(target.baseUrl === undefined ? {} : { baseUrl: target.baseUrl }),
      ...(secret.kind === 'key' ? { key: secret.key } : {}),
      system: prompt.system,
      messages: prompt.messages,
      tools: [...plan.tools],
      taint: [...plan.taint],
      maxSteps: plan.maxSteps,
    });
    if (message === undefined) {
      deps.log('[chat] turn message outside the port contract');
      this.#endTemplate(requestId, 'provider', 'error', character);
      return;
    }
    if (this.#conversation === undefined || this.#conversation.character !== character) {
      // Another character's conversation is replaced: its drafts go with it (M4-15 ai review), null id included.
      this.#endConversation();
      this.#conversation = { id: deps.db.startConversation(character, request.now) ?? null, character };
    }
    const turn: LiveTurn = {
      kind: 'llm',
      requestId,
      id,
      preset: target.preset,
      modelId: target.modelId,
      day: request.day,
      stepInput: request.estimate.stepInput,
      startTaint: plan.taint,
      userText: request.text,
      conversationId: this.#conversation.id,
      character,
      deadline: setTimeout(() => {
        this.#timedOut(id);
      }, TURN_TIMEOUT_MS + MAIN_DEADLINE_GRACE_MS),
      startedSteps: new Set(),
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
      tools: [...plan.tools],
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
    turn.startedSteps.add(call.step);
    // Every tool a turn may offer has a trace line (M4-16 widened the `chat:stream` trace to `TURN_TOOLS`).
    const tool = call.name;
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
        tool,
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
    this.#postAbort(id, false);
    this.#finish(turn, { kind: 'stopped', code: 'timeout' });
    // After the end: a worker that missed its own deadline is stuck (a runner that never settles); its loss finds no turn.
    this.#deps.worker.recycle();
  }

  /** `abort{id}` to a running worker only (posting would fork one); `drain`: recycle it if it never confirms. */
  #postAbort(id: string, drain: boolean): void {
    const { worker } = this.#deps;
    if (!worker.running || !worker.post({ type: 'abort', id }) || !drain) return;
    this.#endDrain();
    this.#drain = {
      id,
      timer: setTimeout(() => {
        this.#drain = undefined;
        this.#deps.log('[chat] abort not confirmed: worker recycled');
        this.#deps.worker.recycle();
      }, MAIN_DEADLINE_GRACE_MS),
    };
  }

  #endDrain(): void {
    if (this.#drain !== undefined) clearTimeout(this.#drain.timer);
    this.#drain = undefined;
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
    for (const step of turn.startedSteps) {
      if (turn.usedSteps.has(step)) continue;
      deps.meter.chargeUnfinished({
        day: turn.day,
        preset: turn.preset,
        modelId: turn.modelId,
        estimateTokens: step === 0 ? turn.stepInput.first : turn.stepInput.later,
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
    const say = this.#pushEnd(turn.requestId, outcome.code, turn.character, retryAfterS);
    // The bubble shows a line: the body says it, as for a template end.
    if (say !== null && !turn.talking) deps.body({ phase: 'talking', emotion: null });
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

  /**
   * An `explain-ci` template (no model call). `ciNone` (or a failure that vanished meanwhile): a plain `done` answer
   * (the character's `ciNone` line, else `chat.ci.none`; nothing is stored, like any template). `ciRed`: the CI facts
   * (`ciRedFacts`), the character's `ciRedNamed` (with a job) / `ciRed` line, then the line for the reason (no
   * provider / unreadable keys / budget), ended with that reason's code.
   */
  #endCiTemplate(
    requestId: string,
    template: CiTemplate,
    failure: CiFailureText | null,
    character: BuiltinCharacter,
  ): void {
    const deps = this.#deps;
    if (template.moment === 'ciNone' || failure === null) {
      const say = this.#noticeLine(character, 'ciNone') ?? cutText(deps.t('chat.ci.none'), SAY_MAX);
      deps.push({ requestId, kind: 'done', messageId: null, say, emotion: NEUTRAL, action: null });
    } else {
      const reason = this.#line(character, template.reason);
      const facts = ciRedFacts(deps.t, failure);
      const own =
        failure.job === null
          ? this.#noticeLine(character, 'ciRed')
          : this.#noticeLine(character, 'ciRedNamed', { job: escapeMarkdown(failure.job) });
      const say = cutText([facts, own, reason].filter((part) => part !== null).join('\n\n'), SAY_MAX);
      deps.push({ requestId, kind: 'error', code: PLAN_CODE[template.reason], say, retryAfterS: null });
    }
    deps.body({ phase: 'talking', emotion: null });
    deps.body({ phase: 'done', action: null });
  }

  #pushEnd(
    requestId: string,
    code: TurnEndCode | EndCode,
    character: BuiltinCharacter | undefined,
    retryAfterS: number | null,
  ): string | null {
    const say = character === undefined ? null : this.#line(character, failureMomentOf(code));
    this.#deps.push({ requestId, kind: 'error', code, say, retryAfterS });
    return say;
  }

  /** The character's dev line (`line.<id>.<moment>`, M4-20); null when the locales lack it or it is empty. */
  #noticeLine(character: BuiltinCharacter, moment: NoticeLineMoment, values?: { readonly job: string }): string | null {
    const key = noticeLineKey(lineCharacterOf(character), moment);
    if (!isMessageKey(key)) return null;
    const text = this.#deps.t(key, values);
    return text.length > 0 ? cutText(text, SAY_MAX) : null;
  }

  #line(character: BuiltinCharacter, moment: AiLineMoment): string | null {
    const key = aiLineKey(lineCharacterOf(character), moment);
    if (!isMessageKey(key)) return null;
    const text = this.#deps.t(key);
    return text.length > 0 ? cutText(text, SAY_MAX) : null;
  }
}

/** The core trigger of a request with this attachment. */
function triggerOf(attachment: Attachment | undefined): TurnTrigger {
  if (attachment === undefined) return { kind: 'message' };
  return attachment.kind === 'ci'
    ? { kind: 'explain-ci' }
    : { kind: 'explain-clipboard', clipboard: attachment.read.content };
}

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
