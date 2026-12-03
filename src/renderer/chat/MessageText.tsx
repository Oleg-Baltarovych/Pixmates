// A message's text in the bubble. M2-21: plain text only — React escapes it, line breaks kept by CSS (`pre-wrap`); no
// Markdown, no links, no HTML. M2-22 replaces this component with the Markdown subset renderer (fences + copy, links
// through main), so every reply and line goes through this one seam.
import styles from './Chat.module.css';

export function MessageText({ text }: { readonly text: string }) {
  return <p className={styles.text}>{text}</p>;
}
