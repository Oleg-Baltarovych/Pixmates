// The memory editor (plan M2-23, D-40, SPEC §6.5): every saved fact with who saved it, edit (the fact becomes the
// user's; main cleans the text and refuses a duplicate or secret-like text), delete, and «clear all» behind a
// confirmation. The count against `MEMORY_FACTS.storedMax` shows why `remember_fact` may answer «memory is full» (no
// eviction: the user decides what goes). The chat's «memory is full» trace line opens settings here.
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import { useStore } from 'zustand';
import { MEMORY_FACTS } from '../../content/ai.ts';
import type { MessageKey, Translate } from '../../i18n/translator.ts';
import { NoteLine, cx, type Note } from './AiSection.tsx';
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

function FactItem({
  fact,
  settings,
  t,
  onNote,
}: {
  readonly fact: MemoryFact;
  readonly settings: Settings;
  readonly t: Translate;
  readonly onNote: (note: Note) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(fact.text);
  const editId = useId();
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  // The field takes focus when the user opens it; «Edit» gets it back when the field closes.
  useEffect(() => {
    if (editing) editRef.current?.focus();
    else if (wasEditing.current) editButtonRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const save = async (event: SubmitEvent): Promise<void> => {
    event.preventDefault();
    const outcome = await settings.actions.updateFact(fact.id, text);
    if (outcome === 'ok') {
      setEditing(false);
      onNote({ key: 'settings.saved', tone: 'ok' });
    } else if (outcome === 'rate-limited' || outcome === 'failed') onNote(failureNote(outcome));
    else onNote({ key: FACT_RESULT[outcome], tone: 'bad' });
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
          <label htmlFor={editId} className={styles.visuallyHidden}>
            {t('settings.memory.editLabel')}
          </label>
          <textarea
            id={editId}
            className={styles.input}
            rows={2}
            maxLength={MEMORY_FACTS.textMax}
            value={text}
            ref={editRef}
            onChange={(event) => {
              setText(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setEditing(false);
                setText(fact.text);
              }
            }}
          />
          <div className={styles.actions}>
            <button type="submit" className={styles.primary} disabled={text.trim().length === 0}>
              {t('settings.save')}
            </button>
            <button
              type="button"
              className={styles.button}
              onClick={() => {
                setEditing(false);
                setText(fact.text);
              }}
            >
              {t('settings.cancel')}
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={styles.fact}>
      <span className={styles.factText}>{fact.text}</span>
      <span className={cx(styles.tag, fact.source === 'user' ? styles.tagFree : styles.tagRec)}>
        {t(fact.source === 'user' ? 'settings.memory.source.user' : 'settings.memory.source.model')}
      </span>
      <span className={styles.factActions}>
        <button
          type="button"
          ref={editButtonRef}
          className={styles.small}
          aria-label={t('settings.memory.editFact', { text: fact.text })}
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
          aria-label={t('settings.memory.deleteFact', { text: fact.text })}
          onClick={() => {
            void settings.actions.deleteFact(fact.id).then((outcome) => {
              if (outcome === 'rate-limited' || outcome === 'failed') onNote(failureNote(outcome));
              else if (outcome === 'gone') onNote({ key: 'settings.memory.deleteFailed', tone: 'bad' });
            });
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
  if (facts === undefined) return null;
  const full = facts.length >= MEMORY_FACTS.storedMax;

  const clear = (): void => {
    confirm({
      title: 'settings.memory.clearConfirm.title',
      body: 'settings.memory.clearConfirm.body',
      confirm: 'settings.memory.clearConfirm.confirm',
      onConfirm: () => {
        void settings.actions.clearMemory().then((outcome) => {
          if (outcome.kind === 'ok')
            setNote({ key: 'settings.memory.cleared', values: { count: outcome.deleted }, tone: 'ok' });
          else if (outcome.kind === 'not-stored') setNote({ key: 'settings.memory.result.not-stored', tone: 'bad' });
          else setNote(failureNote(outcome.kind));
        });
      },
    });
  };

  return (
    <section id="memory" className={styles.section} aria-labelledby="settings-memory-title">
      <h2 id="settings-memory-title" className={styles.subTitle}>
        {t('settings.memory.title')}
      </h2>
      <p className={styles.intro}>{t('settings.memory.desc')}</p>
      <p className={styles.count}>{t('settings.memory.count', { count: facts.length, max: MEMORY_FACTS.storedMax })}</p>
      {full ? <p className={cx(styles.box, styles.boxWarn, styles.boxBody)}>{t('settings.memory.full')}</p> : null}
      {facts.length === 0 ? (
        <p className={styles.prose}>{t('settings.memory.empty')}</p>
      ) : (
        <ul className={styles.facts} aria-label={t('settings.memory.list')}>
          {facts.map((fact) => (
            <FactItem
              key={`${String(fact.id)}:${String(fact.updatedAt)}`}
              fact={fact}
              settings={settings}
              t={t}
              onNote={setNote}
            />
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
