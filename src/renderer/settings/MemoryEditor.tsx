// The memory editor (plan M2-23, D-40, SPEC §6.5): every saved fact with who saved it, edit (the fact becomes the
// user's; main cleans the text and refuses a duplicate or secret-like text), delete, and «clear all» behind a
// confirmation. The count against `MEMORY_FACTS.storedMax` shows why `remember_fact` may answer «memory is full» (no
// eviction: the user decides what goes). The chat's «memory is full» trace line opens settings here
// (`settings:show-section` focuses `MEMORY_HEADING_ID`). Deleting one fact asks first too (rules/ui.md); focus then
// goes to the next row's «Delete», or the heading when none is left. Row buttons are named «Edit» / «Delete» and
// described by the fact's text (no full fact in the accessible name). Rows are keyed by id, so a refresh while a row
// is being edited keeps the draft.
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import { useStore } from 'zustand';
import { MEMORY_FACTS } from '../../content/ai.ts';
import type { MessageKey, Translate } from '../../i18n/translator.ts';
import { cx } from '../shared/cx.ts';
import shared from '../shared/shared.module.css';
import { NoteLine, type Note } from './AiSection.tsx';
import type { ConfirmRequest } from './ConfirmDialog.tsx';
import styles from './Settings.module.css';
import type { MemoryFact, Settings } from './store.ts';

const FACT_RESULT: Record<'not-found' | 'duplicate' | 'secret' | 'not-stored', MessageKey> = {
  'not-found': 'settings.memory.result.not-found',
  duplicate: 'settings.memory.result.duplicate',
  secret: 'settings.memory.result.secret',
  'not-stored': 'settings.memory.result.not-stored',
};

const failureNote = (outcome: 'rate-limited' | 'failed'): Note => ({
  key: outcome === 'rate-limited' ? 'settings.error.rate' : 'settings.error.failed',
  tone: 'bad',
});

/** The memory heading: `settings:show-section` and the focus fallbacks land here (tabIndex -1). */
export const MEMORY_HEADING_ID = 'settings-memory-title';

function FactItem({
  fact,
  settings,
  t,
  onNote,
  onDelete,
}: {
  readonly fact: MemoryFact;
  readonly settings: Settings;
  readonly t: Translate;
  readonly onNote: (note: Note) => void;
  readonly onDelete: (fact: MemoryFact) => void;
}) {
  const textId = useId();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(fact.text);
  /** A refused edit: shown under the field it is about (M2-29 review), cleared when the field changes or closes. */
  const [editNote, setEditNote] = useState<Note>();
  const editId = useId();
  const editNoteId = useId();
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  // The field takes focus when the user opens it; «Edit» gets it back when the field closes.
  useEffect(() => {
    if (editing) editRef.current?.focus();
    else if (wasEditing.current) editButtonRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const empty = text.trim().length === 0;
  const close = (): void => {
    setEditing(false);
    setText(fact.text);
    setEditNote(undefined);
  };
  const save = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    if (empty) return;
    const outcome = await settings.actions.updateFact(fact.id, text);
    if (outcome === 'ok') {
      setEditing(false);
      setEditNote(undefined);
      onNote({ key: 'settings.saved', tone: 'ok' });
    } else if (outcome === 'rate-limited' || outcome === 'failed') setEditNote(failureNote(outcome));
    else setEditNote({ key: FACT_RESULT[outcome], tone: 'bad' });
  };

  if (editing) {
    return (
      <li className={styles.fact}>
        <form
          className={styles.factEdit}
          onSubmit={(event) => {
            void save(event);
          }}
        >
          <label htmlFor={editId} className={shared.visuallyHidden}>
            {t('settings.memory.editLabel')}
          </label>
          <textarea
            id={editId}
            className={styles.input}
            rows={2}
            maxLength={MEMORY_FACTS.textMax}
            value={text}
            ref={editRef}
            aria-invalid={editNote?.tone === 'bad' ? true : undefined}
            aria-describedby={editNoteId}
            onChange={(event) => {
              setText(event.target.value);
              setEditNote(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                close();
              }
            }}
          />
          <NoteLine id={editNoteId} note={editNote} t={t} />
          <div className={styles.actions}>
            {/* aria-disabled, not disabled: focus stays on Save while the field is empty (M2-29 review). */}
            <button type="submit" className={shared.primary} aria-disabled={empty}>
              {t('settings.save')}
            </button>
            <button type="button" className={styles.button} onClick={close}>
              {t('settings.cancel')}
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={styles.fact}>
      <span id={textId} className={styles.factText}>
        {fact.text}
      </span>
      <span className={cx(styles.tag, fact.source === 'user' ? styles.tagSourceUser : styles.tagSourceModel)}>
        {t(fact.source === 'user' ? 'settings.memory.source.user' : 'settings.memory.source.model')}
      </span>
      <span className={styles.factActions}>
        <button
          type="button"
          ref={editButtonRef}
          className={styles.small}
          aria-describedby={textId}
          onClick={() => {
            setText(fact.text);
            setEditing(true);
          }}
        >
          {t('settings.memory.edit')}
        </button>
        <button
          type="button"
          className={styles.small}
          data-fact-delete=""
          aria-describedby={textId}
          onClick={() => {
            onDelete(fact);
          }}
        >
          {t('settings.memory.delete')}
        </button>
      </span>
    </li>
  );
}

export function MemoryEditor({
  settings,
  t,
  confirm,
}: {
  readonly settings: Settings;
  readonly t: Translate;
  readonly confirm: (request: ConfirmRequest) => void;
}) {
  const facts = useStore(settings.store, (s) => s.facts);
  const [note, setNote] = useState<Note>();
  const listRef = useRef<HTMLUListElement>(null);
  if (facts === undefined) return null;
  const full = facts.length >= MEMORY_FACTS.storedMax;

  const clear = (): void => {
    confirm({
      title: 'settings.memory.clearConfirm.title',
      body: 'settings.memory.clearConfirm.body',
      confirm: 'settings.memory.clearConfirm.confirm',
      onConfirm: async () => {
        const outcome = await settings.actions.clearMemory();
        if (outcome.kind === 'ok')
          setNote({ key: 'settings.memory.cleared', values: { count: outcome.deleted }, tone: 'ok' });
        else if (outcome.kind === 'not-stored') setNote({ key: 'settings.memory.result.not-stored', tone: 'bad' });
        else setNote(failureNote(outcome.kind));
      },
      // «Clear all» is gone once the list is empty.
      fallbackFocus: () => document.getElementById(MEMORY_HEADING_ID),
    });
  };

  const heading = (): HTMLElement | null => document.getElementById(MEMORY_HEADING_ID);

  const remove = (fact: MemoryFact): void => {
    const index = facts.findIndex((f) => f.id === fact.id);
    confirm({
      title: 'settings.memory.deleteConfirm.title',
      body: 'settings.memory.deleteConfirm.body',
      bodyValues: { text: fact.text },
      confirm: 'settings.memory.deleteConfirm.confirm',
      onConfirm: async () => {
        const outcome = await settings.actions.deleteFact(fact.id);
        if (outcome === 'rate-limited' || outcome === 'failed') setNote(failureNote(outcome));
        else if (outcome === 'gone') setNote({ key: 'settings.memory.deleteFailed', tone: 'bad' });
      },
      // The row is gone: the next row (now at the same place) takes focus, else the heading.
      fallbackFocus: () =>
        listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-fact-delete]')[index] ?? heading(),
    });
  };

  return (
    <section id="memory" className={styles.section} aria-labelledby={MEMORY_HEADING_ID}>
      <h2 id={MEMORY_HEADING_ID} className={styles.subTitle} tabIndex={-1}>
        {t('settings.memory.title')}
      </h2>
      <p className={styles.intro}>{t('settings.memory.desc')}</p>
      <p className={styles.count}>{t('settings.memory.count', { count: facts.length, max: MEMORY_FACTS.storedMax })}</p>
      {full ? <p className={cx(styles.box, styles.boxWarn, styles.boxBody)}>{t('settings.memory.full')}</p> : null}
      {facts.length === 0 ? (
        <p className={styles.prose}>{t('settings.memory.empty')}</p>
      ) : (
        <ul ref={listRef} className={styles.facts} aria-label={t('settings.memory.list')}>
          {facts.map((fact) => (
            <FactItem key={fact.id} fact={fact} settings={settings} t={t} onNote={setNote} onDelete={remove} />
          ))}
        </ul>
      )}
      <NoteLine note={note} t={t} />
      {facts.length === 0 ? null : (
        <div className={styles.actions}>
          <button type="button" className={styles.danger} onClick={clear}>
            {t('settings.memory.clear')}
          </button>
        </div>
      )}
    </section>
  );
}
