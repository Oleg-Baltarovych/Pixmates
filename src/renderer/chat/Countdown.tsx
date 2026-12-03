// The `busy` end's wait (plan M2-14/M2-21 review): counts down the provider's `retry-after` once a second, then says the
// user may try again. It never resends anything. `role="timer"` keeps it out of the log's announcements (implicit
// `aria-live="off"`).
import { useEffect, useState } from 'react';
import type { Translate } from '../../i18n/translator.ts';
import styles from './Chat.module.css';

const SECOND_MS = 1000;

export function Countdown({ seconds, t }: { readonly seconds: number; readonly t: Translate }) {
  const [left, setLeft] = useState(seconds);
  useEffect(() => {
    if (left <= 0) return;
    const timer = setTimeout(() => {
      setLeft((s) => s - 1);
    }, SECOND_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [left]);
  return (
    <span role="timer" className={styles.retry}>
      {left > 0 ? t('chat.retry.wait', { seconds: String(left) }) : t('chat.retry.ready')}
    </span>
  );
}
