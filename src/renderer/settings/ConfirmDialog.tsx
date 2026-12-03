// A confirmation for a destructive action (rules/ui.md, UI-GUIDE §4): a modal `alertdialog` over a scrim. Focus starts
// on «Cancel» (the safe choice), Tab stays inside the dialog, Esc cancels. The page behind is `inert` while it is
// open; `SettingsApp` captures the opener when the request is made (before `inert` blurs it) and puts focus back on
// it, or on `fallbackFocus` when the action removed the opener (M2-23 review).
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import type { MessageKey, MessageValues, Translate } from '../../i18n/translator.ts';
import styles from './Settings.module.css';

export interface ConfirmRequest {
  readonly title: MessageKey;
  readonly body: MessageKey;
  readonly bodyValues?: MessageValues;
  readonly confirm: MessageKey;
  /** The action; a promise settles when its result is shown (the opener may be gone by then). */
  readonly onConfirm: () => void | Promise<void>;
  /** Where focus goes when the opener is no longer in the page after the action (a removed row, a hidden button). */
  readonly fallbackFocus?: () => HTMLElement | null | undefined;
}

export function ConfirmDialog({
  request,
  onClose,
  onConfirm,
  t,
}: {
  readonly request: ConfirmRequest;
  /** Cancel (button or Esc). */
  readonly onClose: () => void;
  readonly onConfirm: () => void;
  readonly t: Translate;
}) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const buttons = [...(dialogRef.current?.querySelectorAll('button') ?? [])];
    const first = buttons[0];
    const last = buttons.at(-1);
    if (first === undefined || last === undefined) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className={styles.backdrop}>
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className={styles.dialog}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId} className={styles.dialogTitle}>
          {t(request.title)}
        </h2>
        <p id={bodyId} className={styles.dialogBody}>
          {t(request.body, request.bodyValues)}
        </p>
        <div className={styles.dialogActions}>
          <button ref={cancelRef} type="button" className={styles.button} onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button type="button" className={styles.danger} onClick={onConfirm}>
            {t(request.confirm)}
          </button>
        </div>
      </div>
    </div>
  );
}
