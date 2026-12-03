// The settings window (D-37, plan M2-23, UI-GUIDE §3 «Settings window»): the left nav with one section, AI (it grows in
// M5), and the section body: provider, key, limit, usage (`AiSection`) and the memory editor (`MemoryEditor`). The
// page loads everything once and reads the usage and memory again whenever the window gets focus (a chat turn may
// have changed them). A destructive action asks first (`ConfirmDialog`); while it is open the rest of the page is
// `inert`; focus goes back to the control that asked (captured on the request), or to the request's fallback when the
// action removed that control. `settings:show-section` (the chat's «Open memory») scrolls to the memory editor and
// focuses its heading once the facts are shown.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import type { Locale, Translate } from '../../i18n/translator.ts';
import { Icon } from '../shared/icons.tsx';
import { AiSection } from './AiSection.tsx';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog.tsx';
import { MEMORY_HEADING_ID, MemoryEditor } from './MemoryEditor.tsx';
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
  const factsShown = useStore(settings.store, (s) => s.facts !== undefined);
  const showSection = useStore(settings.store, (s) => s.showSection);
  const [confirming, setConfirming] = useState<{
    readonly request: ConfirmRequest;
    readonly opener: HTMLElement | null;
  }>();
  /** Focus to restore once the dialog is gone and the page is no longer `inert` (run after that commit). */
  const pendingFocus = useRef<(() => void) | undefined>(undefined);

  const confirm = useCallback((request: ConfirmRequest): void => {
    // Captured now: once the dialog renders, the page turns `inert` and the opener loses focus.
    const active = document.activeElement;
    setConfirming({ request, opener: active instanceof HTMLElement ? active : null });
  }, []);

  /** The opener if it is still in the page, else the request's fallback. */
  const focusBack = (opener: HTMLElement | null, request: ConfirmRequest): void => {
    if (opener?.isConnected) opener.focus();
    else request.fallbackFocus?.()?.focus();
  };

  const cancel = (): void => {
    if (confirming === undefined) return;
    const { request, opener } = confirming;
    pendingFocus.current = () => {
      focusBack(opener, request);
    };
    setConfirming(undefined);
  };

  const confirmed = (): void => {
    if (confirming === undefined) return;
    const { request, opener } = confirming;
    pendingFocus.current = () => {
      focusBack(opener, request);
    };
    setConfirming(undefined);
    void Promise.resolve(request.onConfirm()).then(() => {
      // The action may have removed the opener (a deleted row, a key no longer saved): use the fallback, unless the
      // user has moved on to another control meanwhile.
      if (opener?.isConnected === true) return;
      const active = document.activeElement;
      if (active === null || active === document.body) request.fallbackFocus?.()?.focus();
    });
  };

  useLayoutEffect(() => {
    if (confirming !== undefined) return;
    const restore = pendingFocus.current;
    pendingFocus.current = undefined;
    restore?.();
  }, [confirming]);

  useEffect(() => {
    if (showSection === undefined || !factsShown || ai !== 'ready') return;
    // Focus scrolls the heading into view (it has tabIndex -1).
    document.getElementById(MEMORY_HEADING_ID)?.focus();
  }, [showSection, factsShown, ai]);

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
              <AiSection settings={settings} locale={locale} t={t} confirm={confirm} />
              <MemoryEditor settings={settings} t={t} confirm={confirm} />
            </>
          ) : null}
        </main>
      </div>
      {confirming === undefined ? null : (
        <ConfirmDialog request={confirming.request} onClose={cancel} onConfirm={confirmed} t={t} />
      )}
    </>
  );
}
