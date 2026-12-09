// The settings window's AI section (plan M2-23, D-36/D-37, UI-GUIDE §3 settings + preset card, SPEC §9): provider
// cards (nothing pre-selected, «recommended» tags, dated cost hints; cloud presets off without `safeStorage`), the
// connection (model + server address for local / custom), the write-only API key («saved» only; the custom key is
// bound to the destination shown), the free provider check, the daily token limit (never under `DAILY_BUDGET_MIN`, no
// off switch), the usage meters, «Reset keys» for a keys file this version cannot use, what the AI receives, and the
// billing links. Every change goes to main, which normalises and answers; the page shows the answer.
import { useEffect, useId, useRef, useState, type SubmitEvent, type ReactNode, type Ref } from 'react';
import { useStore } from 'zustand';
import { DAILY_BUDGET_MIN } from '../../content/ai.ts';
import { PRESET_IDS, PROVIDER_PRESETS, type PresetId } from '../../content/providers.ts';
import type { Locale, MessageKey, MessageValues, PluralKey, Translate } from '../../i18n/translator.ts';
import type { KeyedPreset } from '../../shared/ipc.ts';
import { AI_WORKER_LIMITS } from '../../shared/limits.ts';
import { cx } from '../shared/cx.ts';
import shared from '../shared/shared.module.css';
import type { ConfirmRequest } from './ConfirmDialog.tsx';
import { formatCount, formatMicroUsd, formatUsd } from './format.ts';
import styles from './Settings.module.css';
import type { AiView, Settings, Usage } from './store.ts';

/** A message under a control: a key with its values, good or bad news. */
export interface Note {
  readonly key: MessageKey | PluralKey;
  readonly values?: MessageValues;
  readonly tone: 'ok' | 'bad';
}

/**
 * A polite live region that is always in the tree, so a new note is announced. Good and bad news differ by more than
 * colour (UI-GUIDE §1 p. 8): a ✓ / ✗ glyph by tone, hidden from assistive tech (the words carry the meaning).
 */
export function NoteLine({
  note,
  t,
  id,
}: {
  readonly note: Note | undefined;
  readonly t: Translate;
  readonly id?: string;
}) {
  return (
    <p id={id} role="status" className={cx(styles.noteLine, note?.tone === 'bad' && styles.noteBad)}>
      {note === undefined ? null : (
        <>
          <span aria-hidden="true">{note.tone === 'ok' ? '✓ ' : '✗ '}</span>
          {t(note.key, note.values)}
        </>
      )}
    </p>
  );
}

/** A settings row: title + description on the left, the control on the right (UI-GUIDE §3). */
export function Row({
  title,
  titleId,
  titleRef,
  desc,
  children,
}: {
  readonly title: string;
  readonly titleId?: string;
  /** Set when the row hands focus to its title (a control that went away); the title is then focusable (-1). */
  readonly titleRef?: Ref<HTMLHeadingElement>;
  readonly desc?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className={styles.row}>
      <div className={styles.rowText}>
        <h3 id={titleId} ref={titleRef} className={styles.rowTitle} tabIndex={titleRef === undefined ? undefined : -1}>
          {title}
        </h3>
        {desc === undefined ? null : <div className={styles.rowDesc}>{desc}</div>}
      </div>
      <div className={styles.rowControl}>{children}</div>
    </div>
  );
}

const PRESET_KEYS: Record<PresetId, { readonly name: MessageKey; readonly desc: MessageKey }> = {
  ollama: { name: 'preset.ollama.name', desc: 'preset.ollama.desc' },
  haiku: { name: 'preset.haiku.name', desc: 'preset.haiku.desc' },
  opus: { name: 'preset.opus.name', desc: 'preset.opus.desc' },
  'openai-compatible': { name: 'preset.openaiCompatible.name', desc: 'preset.openaiCompatible.desc' },
};

const KEY_RESULT: Record<
  'invalid' | 'invalid-destination' | 'stale-destination' | 'no-slot' | 'no-secrets' | 'write-failed' | 'newer-file',
  MessageKey
> = {
  invalid: 'settings.key.result.invalid',
  'invalid-destination': 'settings.key.result.invalid-destination',
  'stale-destination': 'settings.key.result.stale-destination',
  'no-slot': 'settings.key.result.no-slot',
  'no-secrets': 'settings.key.result.no-secrets',
  'write-failed': 'settings.key.result.write-failed',
  'newer-file': 'settings.key.result.newer-file',
};

const TEST_RESULT: Record<string, MessageKey> = {
  provider: 'settings.test.code.provider',
  auth: 'settings.test.code.auth',
  'local-down': 'settings.test.code.local-down',
  offline: 'settings.test.code.offline',
  timeout: 'settings.test.code.timeout',
  busy: 'settings.test.code.busy',
  'model-unavailable': 'settings.test.code.model-unavailable',
  'no-provider': 'settings.test.code.no-provider',
  'no-key': 'settings.test.code.no-key',
  'no-secrets': 'settings.test.code.no-secrets',
};

const BILLING_URL = 'https://platform.claude.com/settings/billing';
const OLLAMA_URL = 'https://ollama.com/library';

/** The AI section heading: the nav's «AI» lands here (tabIndex -1). */
export const AI_HEADING_ID = 'settings-ai-title';

const isKeyed = (preset: PresetId): preset is KeyedPreset => preset !== 'ollama';

/** A save outcome as a note: `ok` → «saved», codes → their message. */
function saveNote(outcome: string): Note {
  switch (outcome) {
    case 'ok':
      return { key: 'settings.saved', tone: 'ok' };
    case 'invalid':
      return { key: 'settings.error.invalid', tone: 'bad' };
    case 'rate-limited':
      return { key: 'settings.error.rate', tone: 'bad' };
    default:
      return { key: 'settings.error.failed', tone: 'bad' };
  }
}

function PresetCost({
  preset,
  usage,
  selected,
  locale,
  t,
}: {
  readonly preset: PresetId;
  readonly usage: Usage | undefined;
  readonly selected: boolean;
  readonly locale: Locale;
  readonly t: Translate;
}) {
  const def = PROVIDER_PRESETS[preset];
  if (def.kind === 'local') return <p className={styles.cost}>{t('preset.cost.free')}</p>;
  if (def.kind === 'custom') return <p className={styles.costNote}>{t('preset.cost.custom')}</p>;
  const measured = selected && usage?.kind === 'ok' ? usage.perMessage : null;
  const { hint } = def;
  return (
    <>
      {measured !== null ? (
        <p className={styles.costNote}>
          {t('preset.cost.measured', {
            count: measured.messages,
            usd: formatMicroUsd(locale, measured.costMicroUsd),
          })}
        </p>
      ) : hint.kind === 'usd' ? (
        <>
          <p className={styles.cost}>{t('preset.cost.perMessage', { usd: formatUsd(locale, hint.perMessageUsd) })}</p>
          <p className={styles.costNote}>{t('preset.cost.monthly', { usd: formatUsd(locale, hint.monthlyMaxUsd) })}</p>
        </>
      ) : (
        <p className={styles.cost}>{t('preset.cost.relative', { count: hint.timesHaiku })}</p>
      )}
      <p className={styles.costNote}>{t('preset.cost.asOf', { date: def.prices.asOf })}</p>
    </>
  );
}

function PresetCard({
  preset,
  checked,
  disabled,
  usage,
  locale,
  t,
  onPick,
}: {
  readonly preset: PresetId;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly usage: Usage | undefined;
  readonly locale: Locale;
  readonly t: Translate;
  readonly onPick: (preset: PresetId) => void;
}) {
  const def = PROVIDER_PRESETS[preset];
  const keys = PRESET_KEYS[preset];
  const descId = useId();
  return (
    <label className={cx(styles.card, checked && styles.cardChecked, disabled && styles.cardDisabled)}>
      <input
        type="radio"
        name="preset"
        className={shared.visuallyHidden}
        checked={checked}
        disabled={disabled}
        aria-describedby={descId}
        onChange={() => {
          onPick(preset);
        }}
      />
      <span className={styles.cardName}>{t(keys.name)}</span>
      <span className={styles.tags}>
        {def.recommended ? <span className={cx(styles.tag, styles.tagRec)}>{t('preset.tag.recommended')}</span> : null}
        {def.kind === 'local' ? <span className={cx(styles.tag, styles.tagFree)}>{t('preset.tag.free')}</span> : null}
        {def.kind === 'cloud' && def.hint.kind === 'relative' ? (
          <span className={cx(styles.tag, styles.tagPricey)}>{t('preset.tag.pricey')}</span>
        ) : null}
      </span>
      <PresetCost preset={preset} usage={usage} selected={checked} locale={locale} t={t} />
      <span id={descId} className={styles.cardDesc}>
        {t(keys.desc)}
      </span>
    </label>
  );
}

/** Model + server address of a local or custom preset, saved together with the preset (main checks the pair). */
function ConnectionRows({
  preset,
  view,
  settings,
  t,
  onSaved,
}: {
  readonly preset: 'ollama' | 'openai-compatible';
  readonly view: AiView;
  readonly settings: Settings;
  readonly t: Translate;
  readonly onSaved: () => void;
}) {
  const def = PROVIDER_PRESETS[preset];
  const stored = view.preset === preset;
  const [model, setModel] = useState(stored ? (view.model ?? '') : '');
  const [baseUrl, setBaseUrl] = useState(
    stored ? (view.baseUrl ?? '') : def.kind === 'local' ? def.defaultBaseUrl : '',
  );
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const modelId = useId();
  const urlId = useId();
  // Keyed by the preset only (a save keeps the form, its «saved» note and focus): the stored values come back here.
  useEffect(() => {
    if (!stored) return;
    setModel(view.model ?? '');
    setBaseUrl(view.baseUrl ?? '');
  }, [stored, view.model, view.baseUrl]);

  const empty = baseUrl.trim().length === 0;
  const submit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    if (busy || empty) return;
    setBusy(true);
    const trimmedModel = model.trim();
    const outcome = await settings.actions.setAi({
      preset,
      model: trimmedModel.length === 0 ? null : trimmedModel,
      baseUrl: baseUrl.trim(),
    });
    setBusy(false);
    setNote(saveNote(outcome));
    if (outcome === 'ok') onSaved();
  };

  return (
    <form
      className={styles.connection}
      // Main checks the pair and answers `invalid`: one message path instead of the browser's own bubbles.
      noValidate
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <Row
        title={t('settings.model.title')}
        desc={
          <label htmlFor={modelId}>
            {t(preset === 'ollama' ? 'settings.model.desc.local' : 'settings.model.desc.custom')}
          </label>
        }
      >
        <input
          id={modelId}
          className={cx(styles.input, styles.mono)}
          value={model}
          maxLength={AI_WORKER_LIMITS.modelIdMax}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => {
            setModel(event.target.value);
          }}
        />
      </Row>
      <Row
        title={t('settings.endpoint.title')}
        desc={
          <label htmlFor={urlId}>
            {t(preset === 'ollama' ? 'settings.endpoint.desc.local' : 'settings.endpoint.desc.custom')}
          </label>
        }
      >
        <input
          id={urlId}
          className={cx(styles.input, styles.mono)}
          value={baseUrl}
          type="url"
          inputMode="url"
          maxLength={AI_WORKER_LIMITS.baseUrlMax}
          spellCheck={false}
          autoComplete="off"
          required
          onChange={(event) => {
            setBaseUrl(event.target.value);
          }}
        />
        <div className={styles.actions}>
          {/* aria-disabled, not disabled: the button keeps focus while it saves (M2-29 review). */}
          <button type="submit" className={shared.primary} aria-disabled={busy || empty}>
            {t('settings.save')}
          </button>
        </div>
        <NoteLine note={note} t={t} />
      </Row>
    </form>
  );
}

function KeyRow({
  preset,
  view,
  settings,
  t,
  confirm,
}: {
  readonly preset: KeyedPreset;
  readonly view: AiView;
  readonly settings: Settings;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const [pasted, setPasted] = useState('');
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();
  const statusId = useId();
  const custom = preset === 'openai-compatible';
  // The custom key is bound to the stored endpoint's destination (main gives it); without one there is nothing to bind.
  const destination = custom ? view.keyDestination : null;
  const blocked = custom && destination === null;
  const locked = view.keysLocked;
  const saved = view.keySaved[preset];

  const submit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    if (busy || pasted.trim().length === 0) return;
    setBusy(true);
    const outcome = await settings.actions.setKey(preset, pasted);
    setBusy(false);
    // Write-only: the field never keeps the key, whatever the answer.
    setPasted('');
    if (outcome === 'ok') setNote({ key: 'settings.saved', tone: 'ok' });
    else if (outcome === 'needs-endpoint') setNote({ key: 'settings.key.needEndpoint', tone: 'bad' });
    else if (outcome === 'rate-limited') setNote({ key: 'settings.error.rate', tone: 'bad' });
    else if (outcome === 'failed') setNote({ key: 'settings.error.failed', tone: 'bad' });
    else setNote({ key: KEY_RESULT[outcome], tone: 'bad' });
  };

  const clear = (): void => {
    confirm({
      title: 'settings.key.clearConfirm.title',
      body: 'settings.key.clearConfirm.body',
      confirm: 'settings.key.clearConfirm.confirm',
      onConfirm: async () => {
        const outcome = await settings.actions.clearKey(preset);
        if (outcome === 'ok') setNote({ key: 'settings.key.cleared', tone: 'ok' });
        else if (outcome === 'rate-limited') setNote({ key: 'settings.error.rate', tone: 'bad' });
        else if (outcome === 'failed') setNote({ key: 'settings.error.failed', tone: 'bad' });
        else setNote({ key: KEY_RESULT[outcome], tone: 'bad' });
      },
      fallbackFocus: () => inputRef.current,
    });
  };

  return (
    <Row
      title={t('settings.key.title')}
      desc={
        <>
          <label htmlFor={inputId}>{t('settings.key.desc')}</label>
          {custom ? null : <span className={styles.block}>{t('settings.key.shared')}</span>}
          {custom && destination !== null ? (
            <span className={styles.block}>{t('settings.key.forDestination', { destination })}</span>
          ) : null}
          {custom ? <span className={styles.block}>{t('settings.key.optional')}</span> : null}
        </>
      }
    >
      <p id={statusId} className={cx(styles.keyState, saved && styles.keySaved)}>
        {saved ? (
          <>
            <span aria-hidden="true">✓ </span>
            {t('settings.key.saved')}
          </>
        ) : (
          t('settings.key.none')
        )}
      </p>
      {locked ? (
        <p className={styles.noteLine}>{t('settings.key.lockedHint')}</p>
      ) : blocked ? (
        <p className={styles.noteLine}>{t('settings.key.needEndpoint')}</p>
      ) : (
        <form
          className={styles.inline}
          onSubmit={(event) => {
            void submit(event);
          }}
        >
          <input
            id={inputId}
            ref={inputRef}
            type="password"
            className={cx(styles.input, styles.mono)}
            aria-label={t('settings.key.label')}
            aria-describedby={statusId}
            placeholder={t('settings.key.placeholder')}
            maxLength={2 * AI_WORKER_LIMITS.keyMax}
            autoComplete="off"
            spellCheck={false}
            value={pasted}
            onChange={(event) => {
              setPasted(event.target.value);
            }}
          />
          <button type="submit" className={shared.primary} aria-disabled={busy || pasted.trim().length === 0}>
            {t('settings.save')}
          </button>
        </form>
      )}
      {saved && !locked ? (
        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={clear}>
            {t('settings.key.clear')}
          </button>
        </div>
      ) : null}
      <NoteLine note={note} t={t} />
    </Row>
  );
}

function TestRow({ settings, t }: { readonly settings: Settings; readonly t: Translate }) {
  const [state, setState] = useState<'idle' | 'running'>('idle');
  const [note, setNote] = useState<Note>();
  const run = async (): Promise<void> => {
    if (state === 'running') return;
    setState('running');
    setNote(undefined);
    const outcome = await settings.actions.test();
    setState('idle');
    if (outcome === 'ok') setNote({ key: 'settings.test.ok', tone: 'ok' });
    else if (outcome === 'rate-limited') setNote({ key: 'settings.error.rate', tone: 'bad' });
    else setNote({ key: TEST_RESULT[outcome] ?? 'settings.test.code.failed', tone: 'bad' });
  };
  return (
    <Row title={t('settings.test.title')} desc={t('settings.test.desc')}>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.button}
          aria-disabled={state === 'running'}
          onClick={() => {
            void run();
          }}
        >
          {state === 'running' ? t('settings.test.running') : t('settings.test.run')}
        </button>
      </div>
      <NoteLine note={note} t={t} />
    </Row>
  );
}

function BudgetRow({
  view,
  settings,
  locale,
  t,
}: {
  readonly view: AiView;
  readonly settings: Settings;
  readonly locale: Locale;
  readonly t: Translate;
}) {
  const [value, setValue] = useState(String(view.dailyTokenBudget));
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const noteId = useId();
  useEffect(() => {
    setValue(String(view.dailyTokenBudget));
  }, [view.dailyTokenBudget]);
  const min = formatCount(locale, DAILY_BUDGET_MIN);

  const submit = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const n = Number(value.replace(/[\s  ]/gu, ''));
    if (!Number.isInteger(n) || n < DAILY_BUDGET_MIN) {
      setNote({ key: 'settings.budget.tooLow', values: { min }, tone: 'bad' });
      return;
    }
    setBusy(true);
    const outcome = await settings.actions.setAi({ dailyTokenBudget: n });
    setBusy(false);
    setNote(saveNote(outcome));
  };

  return (
    <Row
      title={t('settings.budget.title')}
      desc={<label htmlFor={inputId}>{t('settings.budget.desc', { min })}</label>}
    >
      <form
        className={styles.inline}
        // The floor is checked here with its own message (the browser's bubble would block the submit silently).
        noValidate
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <input
          id={inputId}
          className={cx(styles.input, styles.number)}
          type="number"
          inputMode="numeric"
          min={DAILY_BUDGET_MIN}
          step={1000}
          aria-describedby={noteId}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setNote(undefined);
          }}
        />
        <button type="submit" className={shared.primary} aria-disabled={busy}>
          {t('settings.save')}
        </button>
      </form>
      <NoteLine id={noteId} note={note} t={t} />
    </Row>
  );
}

function UsageRow({
  usage,
  locale,
  t,
}: {
  readonly usage: Usage | undefined;
  readonly locale: Locale;
  readonly t: Translate;
}) {
  if (usage === undefined) return null;
  if (usage.kind === 'unavailable') {
    return (
      <Row title={t('settings.usage.title')}>
        <p className={styles.prose}>{t('settings.usage.unavailable')}</p>
      </Row>
    );
  }
  const { day, month, dailyTokenBudget } = usage;
  const share = Math.min(1, day.tokens / dailyTokenBudget);
  return (
    <Row title={t('settings.usage.title')} desc={t('settings.usage.note')}>
      <div className={styles.meters}>
        <div className={styles.meterBlock}>
          <p className={styles.meterLabel}>{t('settings.usage.today')}</p>
          <div
            role="meter"
            aria-label={t('settings.usage.today')}
            aria-valuemin={0}
            aria-valuemax={dailyTokenBudget}
            aria-valuenow={Math.min(day.tokens, dailyTokenBudget)}
            aria-valuetext={t('settings.usage.todayOf', {
              count: dailyTokenBudget,
              n: formatCount(locale, day.tokens),
              limit: formatCount(locale, dailyTokenBudget),
            })}
            className={styles.meter}
          >
            <span className={styles.meterFill} style={{ width: `${String(Math.round(share * 100))}%` }} />
          </div>
          <p className={styles.stat}>
            {t('settings.usage.todayOf', {
              count: dailyTokenBudget,
              n: formatCount(locale, day.tokens),
              limit: formatCount(locale, dailyTokenBudget),
            })}
          </p>
          <p className={styles.statNote}>
            {t('settings.usage.costRequests', {
              count: day.requests,
              usd: formatMicroUsd(locale, day.costMicroUsd),
              n: formatCount(locale, day.requests),
            })}
          </p>
        </div>
        <div className={styles.meterBlock}>
          <p className={styles.meterLabel}>{t('settings.usage.month')}</p>
          <p className={styles.stat}>
            {t('settings.usage.tokens', { count: month.tokens, n: formatCount(locale, month.tokens) })}
          </p>
          <p className={styles.statNote}>
            {t('settings.usage.costRequests', {
              count: month.requests,
              usd: formatMicroUsd(locale, month.costMicroUsd),
              n: formatCount(locale, month.requests),
            })}
          </p>
          {usage.perMessage === null ? null : (
            <p className={styles.statNote}>
              {t('preset.cost.measured', {
                count: usage.perMessage.messages,
                usd: formatMicroUsd(locale, usage.perMessage.costMicroUsd),
              })}
            </p>
          )}
        </div>
      </div>
    </Row>
  );
}

/** A button that opens an allow-listed page in the browser; its name says so, the «↗» is decoration. */
function ExternalLink({
  label,
  url,
  settings,
  t,
}: {
  readonly label: string;
  readonly url: string;
  readonly settings: Settings;
  readonly t: Translate;
}) {
  return (
    <button
      type="button"
      className={styles.link}
      aria-label={t('settings.link.external', { label })}
      onClick={() => {
        settings.actions.openLink(url);
      }}
    >
      {label} <span aria-hidden="true">↗</span>
    </button>
  );
}

export function AiSection({
  settings,
  locale,
  t,
  confirm,
}: {
  readonly settings: Settings;
  readonly locale: Locale;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const view = useStore(settings.store, (s) => (s.ai.kind === 'ready' ? s.ai.view : undefined));
  const usage = useStore(settings.store, (s) => s.usage);
  // A card picked but not saved yet (a custom endpoint needs its address first).
  const [picked, setPicked] = useState<PresetId>();
  const [note, setNote] = useState<Note>();
  const [keysNote, setKeysNote] = useState<Note>();
  const providerHeadingRef = useRef<HTMLHeadingElement>(null);
  const providerId = useId();

  if (view === undefined) return null;
  const chosen = picked ?? view.preset ?? undefined;
  const cloudOff = view.secrets === 'no-secrets';

  const pick = (preset: PresetId): void => {
    setNote(undefined);
    const def = PROVIDER_PRESETS[preset];
    // Custom has no default address: it is saved with its form. Ollama gets its loopback default from main.
    if (def.kind === 'custom' && view.preset !== preset) {
      setPicked(preset);
      return;
    }
    setPicked(undefined);
    void settings.actions.setAi({ preset }).then((outcome) => {
      if (outcome !== 'ok') setNote(saveNote(outcome));
    });
  };

  const reset = (): void => {
    confirm({
      title: 'settings.keys.resetConfirm.title',
      body: 'settings.keys.resetConfirm.body',
      confirm: 'settings.keys.resetConfirm.confirm',
      onConfirm: async () => {
        const outcome = await settings.actions.resetKeys();
        setKeysNote(
          outcome === 'ok'
            ? { key: 'settings.keys.resetDone', tone: 'ok' }
            : outcome === 'rate-limited'
              ? { key: 'settings.error.rate', tone: 'bad' }
              : { key: 'settings.keys.resetFailed', tone: 'bad' },
        );
      },
      fallbackFocus: () => providerHeadingRef.current,
    });
  };

  const main = PRESET_IDS.filter((id) => !PROVIDER_PRESETS[id].advanced);
  const advanced = PRESET_IDS.filter((id) => PROVIDER_PRESETS[id].advanced);
  const card = (preset: PresetId) => {
    const off = cloudOff && PROVIDER_PRESETS[preset].kind === 'cloud';
    return (
      <PresetCard
        key={preset}
        preset={preset}
        checked={chosen === preset}
        disabled={off}
        usage={usage}
        locale={locale}
        t={t}
        onPick={pick}
      />
    );
  };
  const chosenDef = chosen === undefined ? undefined : PROVIDER_PRESETS[chosen];
  // Stored before `safeStorage` went away: nothing below can work for it.
  const chosenOff = cloudOff && chosenDef?.kind === 'cloud';

  return (
    <section className={styles.section} aria-labelledby={AI_HEADING_ID}>
      <h2 id={AI_HEADING_ID} className={styles.sectionTitle} tabIndex={-1}>
        {t('settings.ai.title')}
      </h2>
      <p className={styles.intro}>{t('settings.ai.intro')}</p>

      {view.keysLocked ? (
        <div className={cx(styles.box, styles.boxWarn)} role="group" aria-labelledby="settings-keys-locked">
          <h3 id="settings-keys-locked" className={styles.boxTitle}>
            {t('settings.keys.locked.title')}
          </h3>
          <p className={styles.boxBody}>{t('settings.keys.locked.desc')}</p>
          <button type="button" className={styles.danger} onClick={reset}>
            {t('settings.keys.reset')}
          </button>
        </div>
      ) : null}
      <NoteLine note={keysNote} t={t} />

      <div className={styles.provider}>
        <h3 id={providerId} ref={providerHeadingRef} className={styles.rowTitle} tabIndex={-1}>
          {t('settings.provider.title')}
        </h3>
        {chosen === undefined ? <p className={styles.rowDesc}>{t('settings.provider.none')}</p> : null}
        {cloudOff ? (
          <p className={cx(styles.box, styles.boxWarn, styles.boxBody)}>{t('settings.provider.cloudDisabled')}</p>
        ) : null}
        <div role="radiogroup" aria-labelledby={providerId} className={styles.cards}>
          {main.map(card)}
        </div>
        <details className={styles.advanced} open={advanced.some((id) => id === chosen)}>
          <summary className={styles.summary}>{t('settings.provider.advanced')}</summary>
          <div role="radiogroup" aria-label={t('settings.provider.advancedGroup')} className={styles.cards}>
            {advanced.map(card)}
          </div>
        </details>
        <NoteLine note={note} t={t} />
      </div>

      {chosen === undefined || chosenDef === undefined ? null : chosenOff ? (
        <p className={cx(styles.box, styles.boxWarn, styles.boxBody)}>{t('settings.provider.cloudUnavailable')}</p>
      ) : (
        <>
          {chosenDef.kind === 'cloud' ? (
            <Row title={t('settings.model.title')} desc={t('settings.model.desc.cloud')}>
              <p className={cx(styles.mono, styles.fixed)}>{chosenDef.modelId}</p>
            </Row>
          ) : chosen === 'ollama' || chosen === 'openai-compatible' ? (
            <ConnectionRows
              key={`connection-${chosen}`}
              preset={chosen}
              view={view}
              settings={settings}
              t={t}
              onSaved={() => {
                setPicked(undefined);
              }}
            />
          ) : null}
          {isKeyed(chosen) ? (
            <KeyRow key={`key-${chosen}`} preset={chosen} view={view} settings={settings} t={t} confirm={confirm} />
          ) : null}
          {/* A locked keys file has no readable key: the check would only say «no key». */}
          {picked === undefined && !(view.keysLocked && chosenDef.kind === 'cloud') ? (
            <TestRow settings={settings} t={t} />
          ) : null}
        </>
      )}

      <BudgetRow view={view} settings={settings} locale={locale} t={t} />
      <UsageRow usage={usage} locale={locale} t={t} />

      <Row title={t('settings.privacy.title')}>
        <p className={styles.prose}>{t('settings.privacy.body')}</p>
      </Row>
      <Row title={t('settings.billing.title')}>
        <p className={styles.prose}>{t('settings.billing')}</p>
        <div className={styles.actions}>
          <ExternalLink label={t('settings.billing.link')} url={BILLING_URL} settings={settings} t={t} />
          <ExternalLink label={t('settings.ollama.link')} url={OLLAMA_URL} settings={settings} t={t} />
        </div>
      </Row>
    </section>
  );
}
