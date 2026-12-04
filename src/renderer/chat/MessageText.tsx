// A message's text in the bubble (plan M2-21 seam, M2-22). The character's text (replies, stored history, its lines)
// goes through the Markdown subset (`shared/markdown.ts`); the user's own text stays plain (`PlainText`). Every string
// becomes a React text node (escaped): no raw HTML, no `dangerouslySetInnerHTML`, no images. A link is a link only
// when `externalUrl` allows it (https, a host + path on main's allow-list); it asks main to open it (`app:open-link`, main
// checks again), anything else is shown as text with its target. A fenced code block scrolls sideways inside itself and
// gets a copy button once the reply is stored (`chat:copy{messageId, block}`: main copies the stored text). While
// streaming, an unterminated fence is an open block and the caret follows the last character.
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Translate } from '../../i18n/translator.ts';
import { CODE_BLOCKS_MAX } from '../../shared/limits.ts';
import { externalUrl } from '../../shared/links.ts';
import { parseMarkdown, type MdBlock, type MdInline } from '../../shared/markdown.ts';
import styles from './Chat.module.css';
import { CopyButton } from './CopyButton.tsx';

/** What a message needs from the page: copy a stored reply's code block, open an allowed link. */
export interface MessageActions {
  copy(messageId: number, block?: number): Promise<boolean>;
  openLink(url: string): void;
}

interface Ctx {
  readonly messageId: number | null;
  readonly actions: MessageActions;
  readonly t: Translate;
}

/** The user's text: plain, line breaks kept by CSS. */
export function PlainText({ text }: { readonly text: string }) {
  return <p className={styles.text}>{text}</p>;
}

/** The plain text of inline nodes (a refused link's label). */
const plain = (nodes: readonly MdInline[]): string =>
  nodes
    .map((n) => (n.kind === 'text' || n.kind === 'code' ? n.text : n.kind === 'break' ? '\n' : plain(n.children)))
    .join('');

function Inlines({ nodes, ctx }: { readonly nodes: readonly MdInline[]; readonly ctx: Ctx }): ReactNode {
  return nodes.map((node, i) => {
    switch (node.kind) {
      case 'text':
        return node.text;
      case 'break':
        return <br key={i} />;
      case 'code':
        return (
          <code key={i} className={styles.inlineCode}>
            {node.text}
          </code>
        );
      case 'strong':
        return (
          <strong key={i}>
            <Inlines nodes={node.children} ctx={ctx} />
          </strong>
        );
      case 'em':
        return (
          <em key={i}>
            <Inlines nodes={node.children} ctx={ctx} />
          </em>
        );
      case 'link': {
        const href = externalUrl(node.url);
        if (href === undefined) {
          // Not openable here: the label, then where it pointed, all as text.
          const label = plain(node.children);
          return label === node.url ? node.url : `${label} (${node.url})`;
        }
        return (
          <a
            key={i}
            href={href}
            title={href}
            className={styles.link}
            onClick={(event) => {
              // Never navigate the bubble: main opens it in the browser (or refuses).
              event.preventDefault();
              ctx.actions.openLink(href);
            }}
            onAuxClick={(event) => {
              event.preventDefault();
            }}
          >
            <Inlines nodes={node.children} ctx={ctx} />
          </a>
        );
      }
    }
  });
}

/** The streaming caret, drawn after the last character. */
const Caret = () => <span className={styles.caret} aria-hidden="true" />;

function Blocks({
  blocks,
  ctx,
  caret,
}: {
  readonly blocks: readonly MdBlock[];
  readonly ctx: Ctx;
  readonly caret: boolean;
}): ReactNode {
  return blocks.map((block, i) => {
    const last = caret && i === blocks.length - 1;
    switch (block.kind) {
      case 'paragraph':
        return (
          <p key={i} className={styles.para}>
            <Inlines nodes={block.inlines} ctx={ctx} />
            {last ? <Caret /> : null}
          </p>
        );
      case 'heading':
        return (
          <p key={i} className={styles.para}>
            <strong>
              <Inlines nodes={block.inlines} ctx={ctx} />
            </strong>
            {last ? <Caret /> : null}
          </p>
        );
      case 'list': {
        const items = block.items.map((item, j) => (
          <li key={j}>
            <Blocks blocks={item} ctx={ctx} caret={last && j === block.items.length - 1} />
          </li>
        ));
        return block.ordered ? (
          <ol key={i} className={styles.list} start={block.start === 1 ? undefined : block.start}>
            {items}
          </ol>
        ) : (
          <ul key={i} className={styles.list}>
            {items}
          </ul>
        );
      }
      case 'code':
        return <CodeBlock key={i} block={block} ctx={ctx} caret={last} />;
    }
  });
}

/**
 * Whether `ref`'s box scrolls sideways (view state only): measured on mount, whenever `content` changes (a streaming
 * block grows) and on every resize. Without `ResizeObserver` (jsdom) it stays true: always focusable is the safe side.
 */
function useOverflows(ref: RefObject<HTMLElement | null>, content: string): boolean {
  const [overflows, setOverflows] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return;
    const measure = (): void => {
      setOverflows(el.scrollWidth > el.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [ref, content]);
  return overflows;
}

function CodeBlock({
  block,
  ctx,
  caret,
}: {
  readonly block: Extract<MdBlock, { kind: 'code' }>;
  readonly ctx: Ctx;
  readonly caret: boolean;
}) {
  const { messageId, actions, t } = ctx;
  const copyable = messageId !== null && block.index < CODE_BLOCKS_MAX && block.text.length > 0;
  const name = block.lang === null ? t('chat.code') : t('chat.code.lang', { lang: block.lang });
  const pre = useRef<HTMLPreElement>(null);
  const overflows = useOverflows(pre, block.text);
  return (
    <div className={styles.codeBlock}>
      {block.lang === null && !copyable ? null : (
        <div className={styles.codeHead}>
          {block.lang === null ? null : (
            <span className={styles.codeLang} aria-hidden="true">
              {block.lang}
            </span>
          )}
          {copyable ? (
            <CopyButton
              label="chat.copyCode"
              className={styles.codeCopy}
              onCopy={() => actions.copy(messageId, block.index)}
              t={t}
            />
          ) : null}
        </div>
      )}
      {/* A named region; focusable only when it scrolls, so the keyboard can scroll a long line sideways. */}
      <pre ref={pre} className={styles.pre} role="region" aria-label={name} tabIndex={overflows ? 0 : undefined}>
        <code>
          {block.text}
          {caret ? <Caret /> : null}
        </code>
      </pre>
    </div>
  );
}

/**
 * The character's text as Markdown. `messageId`: the stored reply's id (code blocks get copy buttons), null for a
 * preview or a line that is not stored. `streaming`: draw the caret after the last character.
 */
export function MessageText({
  text,
  messageId = null,
  streaming = false,
  actions,
  t,
}: {
  readonly text: string;
  readonly messageId?: number | null;
  readonly streaming?: boolean;
  readonly actions: MessageActions;
  readonly t: Translate;
}) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  const ctx = useMemo<Ctx>(() => ({ messageId, actions, t }), [messageId, actions, t]);
  return (
    <div className={styles.markdown}>
      <Blocks blocks={blocks} ctx={ctx} caret={streaming} />
      {streaming && blocks.length === 0 ? <Caret /> : null}
    </div>
  );
}
