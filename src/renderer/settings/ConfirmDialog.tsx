// A confirmation for a destructive action (rules/ui.md, UI-GUIDE §4): a modal `alertdialog` over the page. Focus starts
// on «Cancel» (the safe choice), Tab stays inside the dialog, Esc cancels, and focus returns to the control that
// opened it. The page behind is `inert` while it is open (set by the caller's layout through `SettingsApp`).
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import type { MessageKey, Translate } from '../../i18n/translator.ts';
import styles from './Settings.module.css';

export interface ConfirmRequest {
  readonly title: MessageKey;
  readonly body: MessageKey;
  readonly confirm: MessageKey;
  readonly onConfirm: () => void;
}

export function ConfirmDialog({
  request,
  onClose,
  t,
}: {
  readonly request: ConfirmRequest;
  readonly onClose: () => void;
  readonly t: Translate;
}) {
  const titleId = useId();
  const bodyId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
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
          {t(request.body)}
        </p>
        <div className={styles.dialogActions}>
          <button ref={cancelRef} type="button" className={styles.button} onClick={onClose}>
            {t('settings.cancel')}
          </button>
          <button
            type="button"
            className={styles.danger}
            onClick={() => {
              onClose();
              request.onConfirm();
            }}
          >
            {t(request.confirm)}
          </button>
        </div>
      </div>
    </div>
  );
}
