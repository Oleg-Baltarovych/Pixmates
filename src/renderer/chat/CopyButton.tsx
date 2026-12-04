// A copy button (plan M2-21 reply copy, M2-22 code block copy): main copies the stored text (`chat:copy`), the page
// only shows the result for `COPY_FEEDBACK_MS`. The button keeps its name (`aria-label`) while the result shows; the
// result is drawn in the button (hidden from assistive tech there) and repeated as visually hidden text beside it,
// outside the button (a name that changes under focus is read inconsistently). Every copy button sits in the chat log,
// whose polite live region announces that text once (M2-29 review: no nested live region, no double announcement).
import { useEffect, useState } from 'react';
import type { MessageKey, Translate } from '../../i18n/translator.ts';
import { Icon } from '../shared/icons.tsx';
import shared from '../shared/shared.module.css';
import styles from './Chat.module.css';

/** How long the copy result shows beside the button's icon. */
const COPY_FEEDBACK_MS = 1500;

export function CopyButton({
  label,
  className,
  onCopy,
  t,
}: {
  /** The button's accessible name. */
  readonly label: MessageKey;
  readonly className: string | undefined;
  /** Asks main to copy; resolves whether it did. */
  readonly onCopy: () => Promise<boolean>;
  readonly t: Translate;
}) {
  const [result, setResult] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (result === 'idle') return;
    const timer = setTimeout(() => {
      setResult('idle');
    }, COPY_FEEDBACK_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [result]);
  const shown = result === 'idle' ? null : t(result === 'copied' ? 'chat.copied' : 'chat.copyFailed');
  return (
    <>
      <button
        type="button"
        className={className}
        aria-label={t(label)}
        title={t(label)}
        onClick={() => {
          void onCopy().then((copied) => {
            setResult(copied ? 'copied' : 'failed');
          });
        }}
      >
        <Icon name="copy" className={styles.copyIcon} />
        <span aria-hidden="true" className={styles.copyState}>
          {shown}
        </span>
      </button>
      <span className={shared.visuallyHidden}>{shown}</span>
    </>
  );
}
