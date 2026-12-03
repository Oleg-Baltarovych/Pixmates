// A copy button (plan M2-21 reply copy, M2-22 code block copy): main copies the stored text (`chat:copy`), the page
// only shows the result for `COPY_FEEDBACK_MS` in an always-present polite live region.
import { useEffect, useState } from 'react';
import type { MessageKey, Translate } from '../../i18n/translator.ts';
import { Icon } from '../shared/icons.tsx';
import styles from './Chat.module.css';

/** How long «copied» replaces the copy button's label. */
const COPY_FEEDBACK_MS = 1500;

export function CopyButton({
  label,
  className,
  onCopy,
  t,
}: {
  /** The button's accessible name while idle. */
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
  return (
    <button
      type="button"
      className={className}
      aria-label={result === 'idle' ? t(label) : undefined}
      title={t(label)}
      onClick={() => {
        void onCopy().then((copied) => {
          setResult(copied ? 'copied' : 'failed');
        });
      }}
    >
      <Icon name="copy" className={styles.copyIcon} />
      {/* Always present, so the result is announced when it appears. */}
      <span aria-live="polite" className={styles.copyState}>
        {result === 'idle' ? null : t(result === 'copied' ? 'chat.copied' : 'chat.copyFailed')}
      </span>
    </button>
  );
}
