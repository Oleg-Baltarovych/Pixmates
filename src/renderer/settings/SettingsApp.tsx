// The settings window (D-37, plan M2-23, UI-GUIDE §3 «Settings window»): the left nav (AI, Memory, Dev companion; it
// grows in M5) and the body: provider, key, limit, usage (`AiSection`), the memory editor (`MemoryEditor`) and the «Dev
// companion» section (`DevSection`, M4-19). The
// page loads everything once and reads the usage and memory again whenever the window gets focus (a chat turn may
// have changed them). A destructive action asks first (`ConfirmDialog`); while it is open the rest of the page is
// `inert`; focus goes back to the control that asked (captured on the request), or to the request's fallback when the
// action removed that control. `settings:show-section` (the chat's «Open memory») scrolls to the memory editor and
// focuses its heading once the facts are shown; the nav's «Memory» goes the same way (`actions.showSection`).
// M2-29 review: the page has a visually hidden h1 (the window title), which takes focus once the page has loaded
// (unless a section was asked for); the nav marks the section last gone to (`aria-current`).
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { useDocumentLang, type Translators } from '../shared/locale.ts';
import { Icon } from '../shared/icons.tsx';
import shared from '../shared/shared.module.css';
import { AI_HEADING_ID, AiSection } from './AiSection.tsx';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog.tsx';
import { DEV_HEADING_ID, DevSection } from './DevSection.tsx';
import { GENERAL_HEADING_ID, GeneralSection } from './GeneralSection.tsx';
import { MEMORY_HEADING_ID, MemoryEditor } from './MemoryEditor.tsx';
import styles from './Settings.module.css';
import type { Settings } from './store.ts';

export function SettingsApp({
  settings,
  translators,
}: {
  readonly settings: Settings;
  readonly translators: Translators;
}) {
  // Main's locale (D-61), read before mount and replaced by each `setLocale` answer.
  const locale = useStore(settings.store, (s) => s.locale);
  const t = translators[locale];
  useDocumentLang(locale);
  const ai = useStore(settings.store, (s) => s.ai.kind);
  const factsShown = useStore(settings.store, (s) => s.facts !== undefined);
  const showSection = useStore(settings.store, (s) => s.showSection);
  const [current, setCurrent] = useState<'general' | 'ai' | 'memory' | 'dev'>('general');
  const titleRef = useRef<HTMLHeadingElement>(null);
  const greeted = useRef(false);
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

  // First focus, once the page has loaded: the page title (a section asked for takes it right after, below).
  useEffect(() => {
    if (ai === 'loading' || greeted.current) return;
    greeted.current = true;
    if (showSection === undefined) titleRef.current?.focus();
  }, [ai, showSection]);

  useEffect(() => {
    if (showSection === undefined || !factsShown || ai !== 'ready') return;
    // Focus scrolls the heading into view (it has tabIndex -1).
    document.getElementById(MEMORY_HEADING_ID)?.focus();
    setCurrent('memory');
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
              {/* Buttons, not fragment links: the page never navigates (main denies it). */}
              <button
                type="button"
                className={styles.navItem}
                aria-current={current === 'general' ? true : undefined}
                onClick={() => {
                  // Focus scrolls the heading into view (it has tabIndex -1).
                  document.getElementById(GENERAL_HEADING_ID)?.focus();
                  setCurrent('general');
                }}
              >
                <Icon name="globe" className={styles.navIcon} />
                {t('settings.nav.general')}
              </button>
            </li>
            <li>
              <button
                type="button"
                className={styles.navItem}
                aria-current={current === 'ai' ? true : undefined}
                onClick={() => {
                  // Focus scrolls the heading into view (it has tabIndex -1).
                  document.getElementById(AI_HEADING_ID)?.focus();
                  setCurrent('ai');
                }}
              >
                <Icon name="gear" className={styles.navIcon} />
                {t('settings.nav.ai')}
              </button>
            </li>
            <li>
              <button
                type="button"
                className={styles.navItem}
                aria-current={current === 'memory' ? true : undefined}
                onClick={() => {
                  settings.actions.showSection('memory');
                }}
              >
                <Icon name="memory" className={styles.navIcon} />
                {t('settings.nav.memory')}
              </button>
            </li>
            <li>
              <button
                type="button"
                className={styles.navItem}
                aria-current={current === 'dev' ? true : undefined}
                onClick={() => {
                  document.getElementById(DEV_HEADING_ID)?.focus();
                  setCurrent('dev');
                }}
              >
                <Icon name="terminal" className={styles.navIcon} />
                {t('settings.nav.dev')}
              </button>
            </li>
          </ul>
        </nav>
        <main id="ai" className={styles.body}>
          <h1 ref={titleRef} className={shared.visuallyHidden} tabIndex={-1}>
            {t('settings.title')}
          </h1>
          {/* «General» needs no AI read: it renders at once. */}
          <GeneralSection settings={settings} t={t} />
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
              <DevSection settings={settings} locale={locale} t={t} confirm={confirm} />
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
