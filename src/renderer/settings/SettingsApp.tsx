// The settings window (D-37, plan M2-23, UI-GUIDE §3 «Settings window»): the left nav with one section, AI (it grows in
// M5), and the section body: provider, key, limit, usage (`AiSection`) and the memory editor (`MemoryEditor`). The
// page loads everything once and reads the usage and memory again whenever the window gets focus (a chat turn may
// have changed them). A destructive action asks first (`ConfirmDialog`); while it is open the rest of the page is
// `inert`.
import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import type { Locale, Translate } from '../../i18n/translator.ts';
import { Icon } from '../shared/icons.tsx';
import { AiSection } from './AiSection.tsx';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog.tsx';
import { MemoryEditor } from './MemoryEditor.tsx';
import styles from './Settings.module.css';
import type { Settings } from './store.ts';

export function SettingsApp({
  settings,
  t,
  locale,
}: {
  readonly settings: Settings;
  readonly t: Translate;
  readonly locale: Locale;
}) {
  const ai = useStore(settings.store, (s) => s.ai.kind);
  const [confirming, setConfirming] = useState<ConfirmRequest>();

  useEffect(() => {
    void settings.actions.load();
    const onFocus = (): void => {
      void settings.actions.refresh();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [settings]);

  useEffect(() => {
    document.title = t('settings.title');
  }, [t]);

  return (
    <>
      <div className={styles.shell} inert={confirming !== undefined}>
        <nav className={styles.nav} aria-label={t('settings.nav')}>
          <ul className={styles.navList}>
            <li>
              {/* A button, not a fragment link: the page never navigates (main denies it). */}
              <button
                type="button"
                className={styles.navItem}
                aria-current="page"
                onClick={() => {
                  document.getElementById('ai')?.scrollTo({ top: 0 });
                }}
              >
                <Icon name="gear" className={styles.navIcon} />
                {t('settings.nav.ai')}
              </button>
            </li>
          </ul>
        </nav>
        <main id="ai" className={styles.body}>
          {ai === 'loading' ? <p className={styles.prose}>{t('settings.loading')}</p> : null}
          {ai === 'failed' ? (
            <p role="alert" className={styles.prose}>
              {t('settings.loadFailed')}
            </p>
          ) : null}
          {ai === 'ready' ? (
            <>
              <AiSection settings={settings} locale={locale} t={t} confirm={setConfirming} />
              <MemoryEditor settings={settings} t={t} confirm={setConfirming} />
            </>
          ) : null}
        </main>
      </div>
      {confirming === undefined ? null : (
        <ConfirmDialog
          request={confirming}
          onClose={() => {
            setConfirming(undefined);
          }}
          t={t}
        />
      )}
    </>
  );
}
