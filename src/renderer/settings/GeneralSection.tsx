// Settings «Загальне» / «General» (language switch LS-06, D-61): one row, the interface language. A segmented
// `radiogroup` (UI-GUIDE §3, like off / ask / auto): native radios, so the arrow keys move and select; the option
// names are endonyms in their own `lang`. A choice applies at once (main switches live and answers the locale now
// current, which re-renders the page); it is not destructive, so nothing asks first.
import { useId, useState } from 'react';
import { useStore } from 'zustand';
import { LOCALES, type Locale, type Translate } from '../../i18n/translator.ts';
import { NoteLine, type Note } from './AiSection.tsx';
import styles from './Settings.module.css';
import type { Settings } from './store.ts';

export const GENERAL_HEADING_ID = 'settings-general-title';

const OPTION_KEY = { uk: 'settings.language.uk', en: 'settings.language.en' } as const satisfies Record<Locale, string>;

export function GeneralSection({ settings, t }: { readonly settings: Settings; readonly t: Translate }) {
  const locale = useStore(settings.store, (s) => s.locale);
  const [note, setNote] = useState<Note>();
  const titleId = useId();
  const hintId = useId();
  const choose = async (next: Locale): Promise<void> => {
    const outcome = await settings.actions.setLocale(next);
    setNote(
      outcome === 'ok'
        ? undefined
        : { key: outcome === 'rate-limited' ? 'settings.error.rate' : 'settings.error.failed', tone: 'bad' },
    );
  };
  return (
    <section id="general" className={styles.section} aria-labelledby={GENERAL_HEADING_ID}>
      <h2 id={GENERAL_HEADING_ID} className={styles.subTitle} tabIndex={-1}>
        {t('settings.general.title')}
      </h2>
      <div className={styles.row}>
        <div className={styles.rowText}>
          <h3 id={titleId} className={styles.rowTitle}>
            {t('settings.language.label')}
          </h3>
          <p id={hintId} className={styles.rowDesc}>
            {t('settings.language.hint')}
          </p>
        </div>
        <div className={styles.rowControl}>
          <div role="radiogroup" aria-labelledby={titleId} aria-describedby={hintId} className={styles.segmented}>
            {LOCALES.map((option) => (
              <label key={option} lang={option} className={styles.segment}>
                <input
                  type="radio"
                  name="settings-locale"
                  value={option}
                  checked={option === locale}
                  onChange={() => {
                    void choose(option);
                  }}
                  // A checked radio fires no change: when the page's locale is a fallback (the read failed) main may
                  // be on the other one, so clicking the shown option still asks main (it dedups and answers the real one).
                  onClick={() => {
                    if (option === locale) void choose(option);
                  }}
                />
                <span>{t(OPTION_KEY[option])}</span>
              </label>
            ))}
          </div>
          <NoteLine note={note} t={t} />
        </div>
      </div>
    </section>
  );
}
